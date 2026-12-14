//! Antigravity 桌面版（Google）会话解析。
//!
//! 存储布局（`~/.gemini/antigravity`，可用 `ANTIGRAVITY_HOME` 覆盖）：
//! - `conversation_summaries.db`：会话索引，`conversation_summaries` 表存标题、预览、
//!   步数、工作区 URI、父子关系与时间；同库的 `conversations_fts` 是它自己的全文索引。
//! - `conversations/<conversation_id>.db`：单个会话的全部步骤，`steps` 表里
//!   `step_payload` 是 protobuf（`exa.cortex_pb.CortexStep`）序列化后的字节，
//!   `step_type` 决定 payload 里哪个字段承载内容。
//!
//! 这些 `.db` 由 Antigravity 的 language server 写入，本模块只做只读解析；
//! 删除时删 `.db` 与它在 `conversation_summaries.db` 里的索引行。

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

use crate::session_manager::cache::{self, TranscriptSources};
use crate::session_manager::model::{EventKind, SessionBlock, ToolKind, ToolStatus};
use crate::session_manager::{SessionMessage, SessionMeta};
use crate::session_paths::antigravity_home;

use super::utils::{
    is_reparse_or_symlink, is_safe_session_id, path_basename, scan_warning, truncate_summary,
    TITLE_MAX_CHARS,
};

const PROVIDER_ID: &str = "antigravity";
const SUMMARIES_DB: &str = "conversation_summaries.db";
/// Antigravity 的 hub 汇总缓存：会话列表的第二份来源，删库后不清它会被重新同步回来。
const HUB_SUMMARIES: &str = "agyhub_summaries_proto.pb";
const BRAIN_DIR: &str = "brain";
const CHAPTER_TITLES_DIR: &str = "chapter_titles";
const CONVERSATIONS_DIR: &str = "conversations";
/// 会话库里可能藏着几个 GB 的终端输出，读取时按这个上限截断单条 payload。
const MAX_PAYLOAD_BYTES: usize = 8 * 1024 * 1024;
const MAX_STEPS: usize = 40_000;
/// 单块正文最多保留的字符数，超出部分标注截断。
const MAX_BLOCK_CHARS: usize = 200_000;

/// Antigravity 的 `step_type`（`CORTEX_STEP_TYPE_*`）里本模块会单独处理的取值。
const STEP_USER_INPUT: u64 = 14;
const STEP_PLANNER_RESPONSE: u64 = 15;
const STEP_ERROR_MESSAGE: u64 = 17;
const STEP_SYSTEM_MESSAGE: u64 = 101;

pub fn session_roots() -> Vec<PathBuf> {
    vec![antigravity_home()]
}

pub fn transcript_sources(path: &Path) -> Result<TranscriptSources, String> {
    // 会话库是 WAL 模式：新写入先落在 `-wal`，主库 mtime 不变。只盯主库会让
    // 「正在进行的会话」一直命中旧正文。
    Ok(cache::sqlite_transcript_sources(path))
}

fn open_read_only(path: &Path) -> Result<Connection, String> {
    let connection = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| format!("无法打开 Antigravity 数据库 {}：{error}", path.display()))?;
    let _ = connection.busy_timeout(std::time::Duration::from_millis(2_000));
    Ok(connection)
}

fn conversation_db_path(home: &Path, conversation_id: &str) -> PathBuf {
    home.join(CONVERSATIONS_DIR)
        .join(format!("{conversation_id}.db"))
}

/// Antigravity 的时间格式带 7 位小数与 `+00:00` 偏移，例如
/// `2026-12-09 06:10:33.3894531+00:00`。全零时间戳（`0001-01-01`）视为缺失。
fn parse_native_timestamp(raw: &str) -> Option<i64> {
    let value = raw.trim();
    if value.is_empty() {
        return None;
    }
    let millis = chrono::DateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S%.f%:z")
        .map(|dt| dt.timestamp_millis())
        .or_else(|_| {
            let prefix = value.get(..value.len().min(19)).ok_or(())?;
            chrono::NaiveDateTime::parse_from_str(prefix, "%Y-%m-%d %H:%M:%S")
                .map(|dt| dt.and_utc().timestamp_millis())
                .map_err(|_| ())
        })
        .ok()?;
    (millis > 0).then_some(millis)
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && index + 2 < bytes.len()
            && bytes[index + 1].is_ascii_hexdigit()
            && bytes[index + 2].is_ascii_hexdigit()
        {
            if let Ok(hex) = std::str::from_utf8(&bytes[index + 1..index + 3]) {
                if let Ok(value) = u8::from_str_radix(hex, 16) {
                    out.push(value);
                    index += 3;
                    continue;
                }
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `["file:///e%3A/%E5%8D%A1%E5%AF%86"]` -> `e:\卡密`；POSIX `file:///home/u/p` -> `/home/u/p`
fn workspace_dir(workspace_uris: &str) -> Option<String> {
    let parsed: Value = serde_json::from_str(workspace_uris).ok()?;
    let first = parsed.as_array()?.iter().find_map(|item| item.as_str())?;
    let rest = first.strip_prefix("file://")?;
    let decoded = percent_decode(rest);
    // `file:///e:/wan` 解码后以 `/e:/` 开头，需剥掉前导 `/`；POSIX `file:///home/u` 必须保留根 `/`。
    let normalized = match decoded.as_bytes() {
        [b'/', drive, b':', ..] if drive.is_ascii_alphabetic() => &decoded[1..],
        _ => decoded.as_str(),
    };
    let is_windows_drive = matches!(
        normalized.as_bytes(),
        [drive, b':', ..] if drive.is_ascii_alphabetic()
    );
    let cleaned = if normalized == "/" {
        "/"
    } else {
        normalized.trim_end_matches(['/', '\\'])
    };
    if cleaned.is_empty() {
        return None;
    }
    Some(if is_windows_drive {
        cleaned.replace('/', "\\")
    } else {
        cleaned.to_owned()
    })
}

struct SummaryRow {
    conversation_id: String,
    title: String,
    preview: String,
    last_modified_at: Option<i64>,
    workspace_uris: String,
    agent_name: String,
    parent_id: Option<String>,
}

fn read_summaries(home: &Path) -> Result<Vec<SummaryRow>, String> {
    let path = home.join(SUMMARIES_DB);
    if !path.exists() {
        return Ok(Vec::new());
    }
    let connection = open_read_only(&path)?;
    let mut statement = connection
        .prepare(
            "SELECT conversation_id, COALESCE(title, ''), COALESCE(preview, ''), \
                    COALESCE(last_modified_time, ''), COALESCE(workspace_uris, '[]'), \
                    COALESCE(agent_name, ''), COALESCE(parent_conversation_id, '') \
             FROM conversation_summaries",
        )
        .map_err(|error| format!("Antigravity 索引表读取失败：{error}"))?;
    let rows = statement
        .query_map([], |row| {
            let modified: String = row.get(3)?;
            let parent: String = row.get(6)?;
            Ok(SummaryRow {
                conversation_id: row.get(0)?,
                title: row.get(1)?,
                preview: row.get(2)?,
                last_modified_at: parse_native_timestamp(&modified),
                workspace_uris: row.get(4)?,
                agent_name: row.get(5)?,
                parent_id: (!parent.trim().is_empty()).then_some(parent),
            })
        })
        .map_err(|error| format!("Antigravity 索引查询失败：{error}"))?;

    let mut out = Vec::new();
    for row in rows {
        match row {
            Ok(item) => out.push(item),
            Err(error) => scan_warning(format!("Antigravity 索引行解析失败：{error}")),
        }
    }
    Ok(out)
}

/// 会话目录里实际存在的 `.db`（跳过 WAL/SHM 边车）。
fn list_conversation_dbs(home: &Path) -> Vec<PathBuf> {
    let dir = home.join(CONVERSATIONS_DIR);
    match fs::symlink_metadata(&dir) {
        Ok(meta) => {
            if is_reparse_or_symlink(&meta) || !meta.is_dir() {
                return Vec::new();
            }
        }
        Err(_) => return Vec::new(),
    }
    let mut files = Vec::new();
    let Ok(entries) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
            continue;
        }
        if path.extension().and_then(|ext| ext.to_str()) != Some("db") {
            continue;
        }
        if fs::symlink_metadata(&path).is_ok_and(|meta| is_reparse_or_symlink(&meta)) {
            continue;
        }
        files.push(path);
    }
    files
}

fn conversation_id_from_path(path: &Path) -> Option<String> {
    path.file_stem()
        .and_then(|stem| stem.to_str())
        .filter(|stem| is_safe_session_id(stem))
        .map(str::to_owned)
}

pub fn scan_sessions() -> Vec<SessionMeta> {
    scan_sessions_in(&antigravity_home())
}

fn scan_sessions_in(home: &Path) -> Vec<SessionMeta> {
    if !home.exists() {
        return Vec::new();
    }
    let summaries = match read_summaries(home) {
        Ok(rows) => rows,
        Err(error) => {
            scan_warning(error);
            Vec::new()
        }
    };
    let mut present: HashMap<String, PathBuf> = HashMap::new();
    for path in list_conversation_dbs(home) {
        if let Some(id) = conversation_id_from_path(&path) {
            present.insert(id, path);
        }
    }

    let mut sessions = Vec::with_capacity(summaries.len() + present.len());
    let mut indexed = std::collections::HashSet::new();
    for summary in summaries {
        let id = summary.conversation_id.trim().to_owned();
        if id.is_empty() || !is_safe_session_id(&id) {
            continue;
        }
        indexed.insert(id.clone());
        let existing = present.get(&id);
        let source_path = conversation_db_path(home, &id);
        let project_dir = workspace_dir(&summary.workspace_uris);
        let title = if summary.title.trim().is_empty() {
            summary.preview.trim().to_owned()
        } else {
            summary.title.trim().to_owned()
        };
        let title = (!title.is_empty()).then(|| truncate_summary(&title, TITLE_MAX_CHARS));
        let summary_text = (!summary.preview.trim().is_empty())
            .then(|| truncate_summary(summary.preview.trim(), 160));
        sessions.push(SessionMeta {
            provider_id: PROVIDER_ID.to_owned(),
            session_id: id,
            residual: existing.is_none(),
            parent_session_id: summary.parent_id,
            archived: false,
            cleanup_pending: false,
            title,
            summary: summary_text,
            project_name: project_dir.as_deref().and_then(path_basename),
            project_dir,
            sidebar_section: None,
            created_at: summary.last_modified_at,
            last_active_at: summary.last_modified_at,
            source_path: Some(source_path.to_string_lossy().into_owned()),
        });
        let _ = summary.agent_name;
    }
    // 索引行缺失的会话库（例如索引被重建过）：仍然列出，标题从会话库自身推断。
    for (id, path) in present {
        if indexed.contains(&id) {
            continue;
        }
        let Some(meta) = read_orphan_meta(&id, &path) else {
            continue;
        };
        sessions.push(meta);
    }

    sessions
}

/// 没有索引行时，从会话库读第一条用户输入当标题，并用文件时间兜底时间轴。
fn read_orphan_meta(id: &str, path: &Path) -> Option<SessionMeta> {
    let stamp = fs::metadata(path).ok()?;
    let last_active_at = stamp
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|delta| delta.as_millis() as i64);
    let title = first_user_text(path)
        .map(|text| truncate_summary(&text, TITLE_MAX_CHARS))
        .filter(|text| !text.trim().is_empty());
    Some(SessionMeta {
        provider_id: PROVIDER_ID.to_owned(),
        session_id: id.to_owned(),
        residual: false,
        parent_session_id: None,
        archived: false,
        cleanup_pending: false,
        title,
        summary: None,
        project_name: None,
        project_dir: None,
        sidebar_section: None,
        created_at: last_active_at,
        last_active_at,
        source_path: Some(path.to_string_lossy().into_owned()),
    })
}

fn first_user_text(path: &Path) -> Option<String> {
    let connection = open_read_only(path).ok()?;
    let mut statement = connection
        .prepare(
            "SELECT step_payload FROM steps WHERE step_type = ?1 AND step_payload IS NOT NULL \
             ORDER BY idx LIMIT 8",
        )
        .ok()?;
    let payloads = statement
        .query_map([STEP_USER_INPUT as i64], |row| row.get::<_, Vec<u8>>(0))
        .ok()?;
    for payload in payloads.flatten() {
        if let Some(text) = user_input_text(&payload) {
            if !text.trim().is_empty() {
                return Some(text);
            }
        }
    }
    None
}

// ---------------------------------------------------------------------------
// protobuf wire 解码
// ---------------------------------------------------------------------------

enum PbValue<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
    Fixed,
}

struct PbField<'a> {
    number: u32,
    value: PbValue<'a>,
}

fn read_varint(buf: &[u8], mut index: usize) -> Option<(u64, usize)> {
    let mut value = 0u64;
    let mut shift = 0u32;
    loop {
        let byte = *buf.get(index)?;
        value |= u64::from(byte & 0x7f) << shift;
        index += 1;
        if byte & 0x80 == 0 {
            return Some((value, index));
        }
        shift += 7;
        if shift > 63 {
            return None;
        }
    }
}

fn parse_pb(buf: &[u8]) -> Vec<PbField<'_>> {
    let mut fields = Vec::new();
    let mut index = 0usize;
    while index < buf.len() {
        let Some((tag, next)) = read_varint(buf, index) else {
            break;
        };
        index = next;
        let number = (tag >> 3) as u32;
        let wire = (tag & 7) as u8;
        if number == 0 {
            break;
        }
        match wire {
            0 => {
                let Some((value, next)) = read_varint(buf, index) else {
                    break;
                };
                fields.push(PbField {
                    number,
                    value: PbValue::Varint(value),
                });
                index = next;
            }
            1 => {
                if index + 8 > buf.len() {
                    break;
                }
                fields.push(PbField {
                    number,
                    value: PbValue::Fixed,
                });
                index += 8;
            }
            2 => {
                let Some((len, next)) = read_varint(buf, index) else {
                    break;
                };
                let len = len as usize;
                if len > buf.len().saturating_sub(next) {
                    break;
                }
                fields.push(PbField {
                    number,
                    value: PbValue::Bytes(&buf[next..next + len]),
                });
                index = next + len;
            }
            5 => {
                if index + 4 > buf.len() {
                    break;
                }
                fields.push(PbField {
                    number,
                    value: PbValue::Fixed,
                });
                index += 4;
            }
            _ => break,
        }
    }
    fields
}

fn pb_bytes<'a>(fields: &[PbField<'a>], number: u32) -> Option<&'a [u8]> {
    fields.iter().find_map(|field| match field.value {
        PbValue::Bytes(bytes) if field.number == number => Some(bytes),
        _ => None,
    })
}

fn pb_varint(fields: &[PbField<'_>], number: u32) -> Option<u64> {
    fields.iter().find_map(|field| match field.value {
        PbValue::Varint(value) if field.number == number => Some(value),
        _ => None,
    })
}

fn pb_string(fields: &[PbField<'_>], number: u32) -> Option<String> {
    let bytes = pb_bytes(fields, number)?;
    if bytes.is_empty() {
        return None;
    }
    let text = String::from_utf8_lossy(bytes).into_owned();
    (!text.trim().is_empty()).then_some(text)
}

fn printable_utf8(bytes: &[u8]) -> Option<&str> {
    let text = std::str::from_utf8(bytes).ok()?;
    if text.trim().is_empty() {
        return None;
    }
    if text
        .chars()
        .any(|ch| ch.is_control() && ch != '\n' && ch != '\r' && ch != '\t')
    {
        return None;
    }
    Some(text)
}

fn clamp_text(text: String) -> String {
    if text.chars().count() <= MAX_BLOCK_CHARS {
        return text;
    }
    let mut truncated: String = text.chars().take(MAX_BLOCK_CHARS).collect();
    truncated.push_str("\n\n…（正文过长，已截断）");
    truncated
}

// ---------------------------------------------------------------------------
// 步骤解析
// ---------------------------------------------------------------------------

fn user_input_text(payload: &[u8]) -> Option<String> {
    let top = parse_pb(payload);
    let body = pb_bytes(&top, 19).or_else(|| pb_bytes(&top, 1))?;
    let inner = parse_pb(body);
    if let Some(text) = pb_string(&inner, 1) {
        return Some(text);
    }
    if let Some(text) = pb_string(&inner, 2) {
        return Some(text);
    }
    if let Some(items) = pb_bytes(&inner, 3) {
        let item = parse_pb(items);
        if let Some(text) = pb_string(&item, 1) {
            return Some(text);
        }
    }
    None
}

struct PlannerParts {
    response: Option<String>,
    thinking: Option<String>,
    thinking_redacted: bool,
    thinking_duration_ms: Option<u64>,
}

fn planner_parts(payload: &[u8]) -> PlannerParts {
    let top = parse_pb(payload);
    let Some(body) = pb_bytes(&top, 20) else {
        return PlannerParts {
            response: None,
            thinking: None,
            thinking_redacted: false,
            thinking_duration_ms: None,
        };
    };
    let inner = parse_pb(body);
    let response = pb_string(&inner, 1).filter(|text| !text.trim().is_empty());
    let modified = pb_string(&inner, 8).filter(|text| !text.trim().is_empty());
    let thinking = pb_string(&inner, 3).filter(|text| !text.trim().is_empty());
    let redacted = pb_varint(&inner, 5).is_some_and(|value| value != 0);
    let duration_ms = pb_bytes(&inner, 11)
        .and_then(|bytes| {
            let fields = parse_pb(bytes);
            let seconds = pb_varint(&fields, 1).unwrap_or(0);
            let nanos = pb_varint(&fields, 2).unwrap_or(0);
            (seconds > 0 || nanos > 0).then_some(
                seconds
                    .saturating_mul(1_000)
                    .saturating_add(nanos / 1_000_000),
            )
        })
        .filter(|value| *value > 0);
    PlannerParts {
        response: response.or(modified),
        thinking,
        thinking_redacted: redacted,
        thinking_duration_ms: duration_ms,
    }
}

struct StepMetadata {
    timestamp_ms: Option<i64>,
    tool_call_id: Option<String>,
    tool_name: Option<String>,
}

fn step_metadata(payload: &[u8]) -> StepMetadata {
    let top = parse_pb(payload);
    let Some(meta) = pb_bytes(&top, 5) else {
        return StepMetadata {
            timestamp_ms: None,
            tool_call_id: None,
            tool_name: None,
        };
    };
    let fields = parse_pb(meta);
    let timestamp_ms = pb_bytes(&fields, 1).and_then(|stamp| {
        let parts = parse_pb(stamp);
        let seconds = pb_varint(&parts, 1).unwrap_or(0);
        (seconds > 0)
            .then(|| i64::try_from(seconds).ok()?.checked_mul(1_000))
            .flatten()
    });
    let (tool_call_id, tool_name) = match pb_bytes(&fields, 4) {
        Some(tool) => {
            let info = parse_pb(tool);
            (pb_string(&info, 1), pb_string(&info, 2))
        }
        None => (None, None),
    };
    StepMetadata {
        timestamp_ms,
        tool_call_id,
        tool_name,
    }
}

/// 工具步骤的内容根：`1/4/5` 是 step_type、status 与 metadata，其余字段里最大的那个
/// 才是工具调用的载荷。不同工具的子消息布局不同，所以这里按「最大的非元数据字段」取。
fn tool_content_root<'a>(top: &[PbField<'a>]) -> Option<&'a [u8]> {
    top.iter()
        .filter_map(|field| match field.value {
            PbValue::Bytes(bytes) if !matches!(field.number, 1..=5) && !bytes.is_empty() => {
                Some(bytes)
            }
            _ => None,
        })
        .max_by_key(|bytes| bytes.len())
}

/// 在工具载荷里找「命令/文件读写」那种 `{1: 输入, 2: 路径, 4: 输出}` 子消息。
/// 部分工具（如 `view_file`）把正文放在 `raw_content`（字段 9）里。
fn find_io_node(buf: &[u8], depth: usize) -> Option<(String, Option<String>, Option<String>)> {
    if depth > 8 {
        return None;
    }
    let fields = parse_pb(buf);
    let input = pb_bytes(&fields, 1).and_then(printable_utf8);
    let output = pb_bytes(&fields, 4)
        .and_then(printable_utf8)
        .or_else(|| pb_bytes(&fields, 9).and_then(printable_utf8));
    if let (Some(input), Some(output)) = (input, output) {
        let path = pb_bytes(&fields, 2)
            .and_then(printable_utf8)
            .map(str::to_owned);
        return Some((input.to_owned(), path, Some(output.to_owned())));
    }
    for field in &fields {
        if let PbValue::Bytes(inner) = field.value {
            if inner.len() > 8 {
                if let Some(found) = find_io_node(inner, depth + 1) {
                    return Some(found);
                }
            }
        }
    }
    None
}

/// 工具卡片标题：命令行优先，其次文件/URI 的末段名。
fn tool_title(raw_name: &str, kind: ToolKind, input: &str, path: Option<&str>) -> String {
    if kind == ToolKind::Shell {
        if let Some(first) = input.lines().map(str::trim).find(|line| !line.is_empty()) {
            return truncate_summary(first, TITLE_MAX_CHARS);
        }
    }
    let candidate = path
        .filter(|value| !value.trim().is_empty())
        .or_else(|| input.trim().starts_with("file://").then_some(input.trim()));
    if let Some(value) = candidate {
        let trimmed = value.trim_end_matches(['/', '\\']);
        if let Some(name) = trimmed
            .rsplit(['/', '\\'])
            .next()
            .filter(|name| !name.is_empty() && *name != "file:")
        {
            return truncate_summary(&percent_decode(name), TITLE_MAX_CHARS);
        }
    }
    if let Some(first) = input.lines().map(str::trim).find(|line| !line.is_empty()) {
        return truncate_summary(first, TITLE_MAX_CHARS);
    }
    raw_name.to_owned()
}

fn collect_strings(buf: &[u8], depth: usize, out: &mut Vec<String>) {
    if depth > 10 || out.len() > 400 {
        return;
    }
    for field in parse_pb(buf) {
        if let PbValue::Bytes(inner) = field.value {
            if let Some(text) = printable_utf8(inner) {
                if text.chars().count() >= 4 {
                    out.push(text.to_owned());
                }
                continue;
            }
            if inner.len() > 4 {
                collect_strings(inner, depth + 1, out);
            }
        }
    }
}

fn tool_kind_for(raw_name: &str) -> ToolKind {
    let lower = raw_name.to_ascii_lowercase();
    if lower.contains("mcp") {
        return ToolKind::Mcp;
    }
    if lower.contains("run_command") || lower.contains("shell") || lower.contains("terminal") {
        return ToolKind::Shell;
    }
    if lower.contains("grep")
        || lower.contains("search")
        || lower.contains("find")
        || lower.contains("list_dir")
    {
        return if lower.contains("web") {
            ToolKind::Web
        } else {
            ToolKind::Search
        };
    }
    if lower.contains("read") || lower.contains("view_file") || lower.contains("view_code") {
        return if lower.contains("url") || lower.contains("web") {
            ToolKind::Web
        } else {
            ToolKind::Read
        };
    }
    if lower.contains("write") || lower.contains("create") {
        return ToolKind::Write;
    }
    if lower.contains("edit") || lower.contains("diff") || lower.contains("replace") {
        return ToolKind::Edit;
    }
    if lower.contains("subagent") || lower.contains("swarm") || lower.contains("browser") {
        return ToolKind::Agent;
    }
    if lower.contains("question") || lower.contains("ask") {
        return ToolKind::Ask;
    }
    if lower.contains("task") || lower.contains("todo") || lower.contains("step") {
        return ToolKind::Todo;
    }
    ToolKind::Other
}

struct ToolParts {
    title: String,
    input: String,
    output: Option<String>,
    status: ToolStatus,
}

fn tool_parts(payload: &[u8], raw_name: &str) -> ToolParts {
    let kind = tool_kind_for(raw_name);
    let top = parse_pb(payload);
    let Some(root) = tool_content_root(&top) else {
        return ToolParts {
            title: raw_name.to_owned(),
            input: String::new(),
            output: None,
            status: ToolStatus::Success,
        };
    };

    if let Some((input, path, output)) = find_io_node(root, 0) {
        return ToolParts {
            title: tool_title(raw_name, kind, &input, path.as_deref()),
            input,
            output,
            status: ToolStatus::Success,
        };
    }

    let mut strings = Vec::new();
    collect_strings(root, 0, &mut strings);
    strings.sort_by_key(|text| std::cmp::Reverse(text.chars().count()));
    let output = strings
        .iter()
        .find(|text| text.chars().count() >= 512)
        .cloned();
    let input = strings
        .iter()
        .find(|text| output.as_deref().is_none_or(|out| out != *text))
        .cloned()
        .unwrap_or_default();
    ToolParts {
        title: tool_title(raw_name, kind, &input, None),
        input,
        output,
        status: ToolStatus::Success,
    }
}

fn line_count(text: &str) -> u32 {
    text.lines().count() as u32
}

fn tool_blocks(payload: &[u8], meta: &StepMetadata) -> Vec<SessionBlock> {
    let raw_name = meta
        .tool_name
        .clone()
        .unwrap_or_else(|| "antigravity_tool".to_owned());
    let call_id = meta
        .tool_call_id
        .clone()
        .unwrap_or_else(|| format!("antigravity-{}", raw_name));
    let parts = tool_parts(payload, &raw_name);
    let kind = tool_kind_for(&raw_name);
    let mut blocks = vec![SessionBlock::ToolCall {
        id: call_id.clone(),
        raw_name: raw_name.clone(),
        kind,
        title: parts.title,
        detail: None,
        server: None,
        input_preview: {
            let preview: String = parts.input.chars().take(4_000).collect();
            preview
        },
        input_total_len: parts.input.chars().count() as u32,
        input_full: None,
        diff: None,
        by_user: false,
    }];
    if let Some(output) = parts.output {
        let total_len = output.chars().count() as u32;
        let truncated = total_len as usize > 8_000;
        let preview: String = output.chars().take(8_000).collect();
        blocks.push(SessionBlock::ToolResult {
            call_id,
            status: parts.status,
            preview,
            total_len,
            line_count: line_count(&output),
            truncated,
            full: None,
            exit_code: None,
            duration_ms: None,
            images: Vec::new(),
            saved_path: None,
        });
    }
    blocks
}

fn message_from_step(
    step_type: u64,
    payload: &[u8],
    meta: &StepMetadata,
    turn_id: &str,
) -> Option<SessionMessage> {
    match step_type {
        STEP_USER_INPUT => {
            let text = user_input_text(payload)?;
            let mut message = SessionMessage::from_blocks(
                "user",
                meta.timestamp_ms,
                vec![SessionBlock::text(clamp_text(text))],
            );
            message.turn_id = Some(turn_id.to_owned());
            Some(message)
        }
        STEP_PLANNER_RESPONSE => {
            let parts = planner_parts(payload);
            let mut blocks = Vec::new();
            if parts.thinking_redacted {
                blocks.push(SessionBlock::Thinking {
                    text: String::new(),
                    summary: None,
                    redacted: true,
                    duration_ms: parts.thinking_duration_ms,
                    full: None,
                });
            } else if let Some(thinking) = parts.thinking {
                blocks.push(SessionBlock::Thinking {
                    text: clamp_text(thinking),
                    summary: None,
                    redacted: false,
                    duration_ms: parts.thinking_duration_ms,
                    full: None,
                });
            }
            if let Some(response) = parts.response {
                blocks.push(SessionBlock::text(clamp_text(response)));
            }
            if blocks.is_empty() {
                return None;
            }
            let mut message = SessionMessage::from_blocks("assistant", meta.timestamp_ms, blocks);
            message.turn_id = Some(turn_id.to_owned());
            Some(message)
        }
        STEP_ERROR_MESSAGE => {
            let top = parse_pb(payload);
            let text = pb_string(&top, 1)
                .or_else(|| pb_string(&top, 2))
                .or_else(|| {
                    let mut strings = Vec::new();
                    collect_strings(payload, 0, &mut strings);
                    strings.into_iter().max_by_key(|text| text.chars().count())
                })?;
            let mut message = SessionMessage::from_blocks(
                "assistant",
                meta.timestamp_ms,
                vec![SessionBlock::event(
                    EventKind::Error,
                    Some(clamp_text(text)),
                    None,
                )],
            );
            message.turn_id = Some(turn_id.to_owned());
            Some(message)
        }
        STEP_SYSTEM_MESSAGE => {
            let top = parse_pb(payload);
            let text = pb_string(&top, 1).or_else(|| {
                let mut strings = Vec::new();
                collect_strings(payload, 0, &mut strings);
                strings.into_iter().max_by_key(|text| text.chars().count())
            })?;
            // 大量系统步只是会话/轨迹 ID 标记，进阅读器只会变成噪声。
            if text.trim().chars().count() < 40 {
                return None;
            }
            let mut message = SessionMessage::from_blocks(
                "system",
                meta.timestamp_ms,
                vec![SessionBlock::event(
                    EventKind::Info,
                    Some(clamp_text(text)),
                    None,
                )],
            );
            message.injected = true;
            message.turn_id = Some(turn_id.to_owned());
            Some(message)
        }
        _ => {
            // 其余 step 都是工具调用/结果（RUN_COMMAND / VIEW_FILE / GREP_SEARCH /
            // MCP_TOOL / GENERIC 等），载荷结构各不相同，统一按 io 节点或最长文本提取。
            let blocks = tool_blocks(payload, meta);
            if blocks.is_empty() {
                return None;
            }
            let mut message = SessionMessage::from_blocks("tool", meta.timestamp_ms, blocks);
            message.turn_id = Some(turn_id.to_owned());
            Some(message)
        }
    }
}

pub fn load_messages(path: &Path) -> Result<Vec<SessionMessage>, String> {
    let connection = open_read_only(path)?;
    let mut statement = connection
        .prepare(
            "SELECT step_type, step_payload FROM steps \
             WHERE step_payload IS NOT NULL ORDER BY idx LIMIT ?1",
        )
        .map_err(|error| format!("Antigravity 步骤查询失败：{error}"))?;
    let rows = statement
        .query_map([MAX_STEPS as i64], |row| {
            let step_type: i64 = row.get(0)?;
            let payload: Vec<u8> = row.get(1)?;
            Ok((step_type as u64, payload))
        })
        .map_err(|error| format!("Antigravity 步骤读取失败：{error}"))?;

    let mut messages = Vec::new();
    let mut turn = 0usize;
    for row in rows {
        let Ok((step_type, payload)) = row else {
            continue;
        };
        if payload.is_empty() {
            continue;
        }
        let payload = if payload.len() > MAX_PAYLOAD_BYTES {
            &payload[..MAX_PAYLOAD_BYTES]
        } else {
            payload.as_slice()
        };
        let meta = step_metadata(payload);
        if step_type == STEP_USER_INPUT {
            turn += 1;
        }
        let turn_id = format!("t{turn}");
        if let Some(message) = message_from_step(step_type, payload, &meta, &turn_id) {
            messages.push(message);
        }
    }
    Ok(messages)
}

// ---------------------------------------------------------------------------
// 删除
// ---------------------------------------------------------------------------

fn expected_session_path(root: &Path, session_id: &str) -> PathBuf {
    conversation_db_path(root, session_id)
}

/// 路径比较用的规范化形态：统一分隔符，Windows 下去掉 `canonicalize` 追加的
/// `\\?\` 前缀并忽略大小写。删除入口可能拿到扫描期的原始路径，也可能拿到
/// `canonicalize` 之后的根，两者必须能对上同一个会话。
fn path_key(path: &Path) -> String {
    let text = path.to_string_lossy().replace('/', "\\");
    let trimmed = text.strip_prefix("\\\\?\\").unwrap_or(&text);
    if cfg!(windows) {
        trimmed.to_ascii_lowercase()
    } else {
        trimmed.to_owned()
    }
}

fn reject_reparse_or_symlink(path: &Path, label: &str) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if is_reparse_or_symlink(&meta) => Err(format!(
            "{label}是符号链接或重解析点，拒绝操作：{}",
            path.display()
        )),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("无法检查{label} {}：{error}", path.display())),
    }
}

pub fn preflight_delete(root: &Path, path: &Path, session_id: &str) -> Result<(), String> {
    if !is_safe_session_id(session_id) {
        return Err(format!("会话 ID 不合法：{session_id}"));
    }
    reject_reparse_or_symlink(root, "Antigravity 根目录")?;
    reject_reparse_or_symlink(&root.join(CONVERSATIONS_DIR), "Antigravity 会话目录")?;
    reject_reparse_or_symlink(&root.join(SUMMARIES_DB), "Antigravity 索引库")?;
    reject_reparse_or_symlink(&root.join(HUB_SUMMARIES), "Antigravity hub 汇总")?;
    let expected = expected_session_path(root, session_id);
    if path_key(path) != path_key(&expected) {
        return Err(format!(
            "会话路径与 Antigravity 存储布局不符：{}",
            path.display()
        ));
    }
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if is_reparse_or_symlink(&meta) {
                return Err(format!(
                    "会话文件是符号链接或重解析点，拒绝删除：{}",
                    path.display()
                ));
            }
            if !meta.is_file() {
                return Err(format!("会话路径不是文件：{}", path.display()));
            }
        }
        // 索引行还在、会话库已消失：允许通过，由删除阶段清理索引残留。
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(format!("无法检查会话文件 {}：{error}", path.display()));
        }
    }
    Ok(())
}

/// 从会话索引里删掉这一行；索引库被占用时返回错误，由上层转成「待清理」。
fn remove_index_row(root: &Path, session_id: &str) -> Result<(), String> {
    let path = root.join(SUMMARIES_DB);
    if !path.exists() {
        return Ok(());
    }
    let connection = Connection::open_with_flags(
        &path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| format!("无法写入 Antigravity 索引 {}：{error}", path.display()))?;
    connection
        .busy_timeout(std::time::Duration::from_millis(3_000))
        .map_err(|error| format!("Antigravity 索引忙等设置失败：{error}"))?;
    connection
        .execute(
            "DELETE FROM conversation_summaries WHERE conversation_id = ?1",
            [session_id],
        )
        .map_err(|error| format!("Antigravity 索引行删除失败：{error}"))?;
    // `conversations_fts` 是它自己的全文索引、`conversation_parents` 记子会话归属，
    // 两者都是尽力同步：缺表或写入被拒不该让「记录已删除」变成失败。
    let _ = connection.execute(
        "DELETE FROM conversations_fts WHERE conversation_id = ?1",
        [session_id],
    );
    let _ = connection.execute(
        "DELETE FROM conversation_parents WHERE conversation_id = ?1 OR parent_id = ?1",
        [session_id],
    );
    Ok(())
}

pub fn delete_session(root: &Path, path: &Path, session_id: &str) -> Result<bool, String> {
    preflight_delete(root, path, session_id)?;
    // 先删索引与 hub 汇总缓存：两处索引任一删不掉就不要再动会话库，否则列表里
    // 会留下「点开就转圈」或被重新同步回来的幽灵条目。
    remove_index_row(root, session_id)?;
    remove_hub_summary(root, session_id)?;
    let existed = path.exists();
    if existed {
        fs::remove_file(path)
            .map_err(|error| format!("删除 Antigravity 会话库失败 {}：{error}", path.display()))?;
    }
    for suffix in ["-wal", "-shm"] {
        let sidecar = PathBuf::from(format!("{}{suffix}", path.display()));
        if let Err(error) = super::utils::remove_path_if_exists(&sidecar) {
            log::warn!(
                "Antigravity 边车文件清理失败 {}: {error}",
                sidecar.display()
            );
        }
    }
    remove_conversation_scratch(root, session_id);
    Ok(existed)
}

/// 从 hub 汇总缓存里摘掉一个会话条目。
///
/// 该文件是 `repeated <Summary>` 的 protobuf（每条目首字段为会话 ID）。这里只过滤
/// 条目、其余字段按原始字节顺序保留，解析一旦出错就返回 `None` 让调用方原样保留
/// 文件——宁可留下缓存，也不写坏 Antigravity 的索引。
fn strip_hub_entry(bytes: &[u8], session_id: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0usize;
    let mut removed = false;
    while index < bytes.len() {
        let start = index;
        let (tag, after_tag) = read_varint(bytes, index)?;
        index = after_tag;
        let number = (tag >> 3) as u32;
        let wire = (tag & 7) as u8;
        if number == 0 {
            return None;
        }
        let mut payload: Option<(usize, usize)> = None;
        let end = match wire {
            0 => read_varint(bytes, index)?.1,
            1 => index + 8,
            2 => {
                let (len, after) = read_varint(bytes, index)?;
                let len = usize::try_from(len).ok()?;
                let end = after.checked_add(len)?;
                payload = Some((after, end));
                end
            }
            5 => index + 4,
            _ => return None,
        };
        if end > bytes.len() {
            return None;
        }
        index = end;
        if let Some((body_start, body_end)) = payload {
            if number == 1 && entry_matches(&bytes[body_start..body_end], session_id) {
                removed = true;
                continue;
            }
        }
        out.extend_from_slice(&bytes[start..end]);
    }
    removed.then_some(out)
}

fn entry_matches(body: &[u8], session_id: &str) -> bool {
    pb_string(&parse_pb(body), 1).is_some_and(|value| value == session_id)
}

fn remove_hub_summary(root: &Path, session_id: &str) -> Result<(), String> {
    let path = root.join(HUB_SUMMARIES);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("读取 Antigravity hub 汇总失败：{error}")),
    };
    let Some(updated) = strip_hub_entry(&bytes, session_id) else {
        return Ok(());
    };
    super::utils::atomic_write_file(&path, |file| file.write_all(&updated))
        .map_err(|error| format!("替换 Antigravity hub 汇总失败：{error}"))
}

/// 会话自带的工作区与章节标题：都按会话 ID 命名，删会话时一并回收。
fn remove_conversation_scratch(root: &Path, session_id: &str) {
    let brain_root = root.join(BRAIN_DIR);
    if fs::symlink_metadata(&brain_root)
        .is_ok_and(|meta| meta.is_dir() && !is_reparse_or_symlink(&meta))
    {
        let brain = brain_root.join(session_id);
        if let Ok(meta) = fs::symlink_metadata(&brain) {
            if meta.is_dir() && !is_reparse_or_symlink(&meta) {
                if let Err(error) = fs::remove_dir_all(&brain) {
                    log::warn!(
                        "Antigravity 会话工作区清理失败 {}：{error}",
                        brain.display()
                    );
                }
            }
        }
    }
    let chapter_root = root.join(CHAPTER_TITLES_DIR);
    if fs::symlink_metadata(&chapter_root)
        .is_ok_and(|meta| meta.is_dir() && !is_reparse_or_symlink(&meta))
    {
        let chapter = chapter_root.join(format!("{session_id}.pb"));
        if let Err(error) = super::utils::remove_path_if_exists(&chapter) {
            log::warn!(
                "Antigravity 章节标题清理失败 {}：{error}",
                chapter.display()
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_native_timestamp_with_offsets() {
        let millis = parse_native_timestamp("2026-12-09 06:10:33.3894531+00:00").unwrap();
        let stamp = chrono::DateTime::from_timestamp_millis(millis).unwrap();
        assert_eq!(
            stamp.format("%Y-%m-%d %H:%M:%S").to_string(),
            "2026-12-09 06:10:33"
        );
        assert_eq!(millis % 1000, 389);
        assert!(parse_native_timestamp("0001-01-01 00:00:00+00:00").is_none());
        assert!(parse_native_timestamp("中文异常时间戳字符串").is_none());
    }

    #[test]
    fn decodes_workspace_uri_to_windows_and_posix_paths() {
        assert_eq!(
            workspace_dir(r#"["file:///e%3A/%E5%8D%A1%E5%AF%86"]"#).as_deref(),
            Some("e:\\卡密")
        );
        assert_eq!(
            workspace_dir(r#"["file:///e:/wan"]"#).as_deref(),
            Some("e:\\wan")
        );
        assert_eq!(
            workspace_dir(r#"["file:///home/user/proj"]"#).as_deref(),
            Some("/home/user/proj")
        );
        assert_eq!(percent_decode("100%完成"), "100%完成");
        assert!(workspace_dir("[]").is_none());
    }

    #[test]
    fn reads_varints_and_length_delimited_fields() {
        // field 1 varint 14, field 3 string "hi"
        let bytes = [0x08, 0x0e, 0x1a, 0x02, b'h', b'i'];
        let fields = parse_pb(&bytes);
        assert_eq!(pb_varint(&fields, 1), Some(14));
        assert_eq!(pb_string(&fields, 3).as_deref(), Some("hi"));
    }

    #[test]
    fn stops_at_truncated_payload() {
        // length says 10 bytes but only 2 present
        let bytes = [0x1a, 0x0a, b'h', b'i'];
        let fields = parse_pb(&bytes);
        assert!(fields.is_empty());
    }

    #[test]
    fn maps_tool_names_to_kinds() {
        assert_eq!(tool_kind_for("run_command"), ToolKind::Shell);
        assert_eq!(tool_kind_for("grep_search"), ToolKind::Search);
        assert_eq!(tool_kind_for("list_dir"), ToolKind::Search);
        assert_eq!(tool_kind_for("view_file"), ToolKind::Read);
        assert_eq!(tool_kind_for("view_code_item"), ToolKind::Read);
        assert_eq!(tool_kind_for("read_file"), ToolKind::Read);
        assert_eq!(tool_kind_for("write_file"), ToolKind::Write);
        assert_eq!(tool_kind_for("mcp__github__search"), ToolKind::Mcp);
        assert_eq!(tool_kind_for("whatever"), ToolKind::Other);
    }

    #[test]
    fn finds_io_node_in_nested_payload() {
        // { 2: { 3: { 1: "ls", 2: "e:/x", 4: "a.txt" } } }
        let leaf = [
            0x0a, 0x02, b'l', b's', 0x12, 0x04, b'e', b':', b'/', b'x', 0x22, 0x05, b'a', b'.',
            b't', b'x', b't',
        ];
        let mut mid = vec![0x1a, leaf.len() as u8];
        mid.extend_from_slice(&leaf);
        let mut root = vec![0x12, mid.len() as u8];
        root.extend_from_slice(&mid);
        let found = find_io_node(&root, 0).expect("io node");
        assert_eq!(found.0, "ls");
        assert_eq!(found.1.as_deref(), Some("e:/x"));
        assert_eq!(found.2.as_deref(), Some("a.txt"));
    }

    #[test]
    #[ignore = "manual: reads the local Antigravity session store"]
    fn live_scan_and_load() {
        let metas = scan_sessions();
        println!("sessions: {}", metas.len());
        for meta in metas.iter().take(6) {
            println!(
                "- {} | title={:?} | parent={:?} | residual={} | dir={:?} | at={:?}",
                meta.session_id,
                meta.title,
                meta.parent_session_id,
                meta.residual,
                meta.project_dir,
                meta.last_active_at
            );
        }
        let mut biggest: Option<(&SessionMeta, u64)> = None;
        for meta in &metas {
            let size = meta
                .source_path
                .as_deref()
                .and_then(|path| fs::metadata(path).ok())
                .map(|meta| meta.len())
                .unwrap_or(0);
            if biggest.map(|(_, best)| size > best).unwrap_or(true) {
                biggest = Some((meta, size));
            }
        }
        let Some((target, size)) = biggest else {
            println!("no session to load");
            return;
        };
        println!(
            "\nloading {} ({} MB)",
            target.session_id,
            size / 1024 / 1024
        );
        let path = target.source_path.as_deref().unwrap();
        let messages = load_messages(Path::new(path)).expect("load messages");
        println!("messages: {}", messages.len());
        let mut counts = std::collections::BTreeMap::new();
        for message in &messages {
            *counts.entry(message.role.clone()).or_insert(0) += 1;
        }
        println!("roles: {counts:?}");
        for message in messages.iter().take(8) {
            println!(
                "  [{}] ts={:?} blocks={} :: {:?}",
                message.role,
                message.ts,
                message.blocks.len(),
                message
                    .content
                    .chars()
                    .take(90)
                    .collect::<String>()
                    .replace('\n', "\\n")
            );
        }
        for message in messages.iter().filter(|m| m.role == "tool").take(4) {
            let json = serde_json::to_string(&message.blocks).unwrap();
            println!("\nTOOL >> {}", json.chars().take(900).collect::<String>());
        }
    }

    fn pb_varint_field(number: u32, value: u64) -> Vec<u8> {
        let mut out = Vec::new();
        let mut tag = number << 3;
        loop {
            let byte = (tag & 0x7f) as u8;
            tag >>= 7;
            if tag == 0 {
                out.push(byte);
                break;
            }
            out.push(byte | 0x80);
        }
        let mut value = value;
        loop {
            let byte = (value & 0x7f) as u8;
            value >>= 7;
            if value == 0 {
                out.push(byte);
                break;
            }
            out.push(byte | 0x80);
        }
        out
    }

    fn pb_bytes_field(number: u32, body: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut tag = (number << 3) | 2;
        loop {
            let byte = (tag & 0x7f) as u8;
            tag >>= 7;
            if tag == 0 {
                out.push(byte);
                break;
            }
            out.push(byte | 0x80);
        }
        let mut len = body.len();
        loop {
            let byte = (len & 0x7f) as u8;
            len >>= 7;
            if len == 0 {
                out.push(byte);
                break;
            }
            out.push(byte | 0x80);
        }
        out.extend_from_slice(body);
        out
    }

    fn fixture_home() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join(CONVERSATIONS_DIR)).unwrap();

        // 索引行：标题/工作区/父子关系
        let summaries = dir.path().join(SUMMARIES_DB);
        let connection = Connection::open(&summaries).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE conversation_summaries (\
                    conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT '', \
                    preview text NOT NULL DEFAULT '', step_count integer NOT NULL DEFAULT 0, \
                    last_modified_time datetime NOT NULL, workspace_uris text NOT NULL, \
                    status text NOT NULL DEFAULT '', source text NOT NULL DEFAULT '', \
                    project_id text NOT NULL DEFAULT '', agent_name text NOT NULL DEFAULT '', \
                    parent_conversation_id text NOT NULL DEFAULT '', \
                    nesting_depth integer NOT NULL DEFAULT 0, battle_id text NOT NULL DEFAULT '', \
                    winning_conversation_id text NOT NULL DEFAULT '', \
                    not_fully_idle numeric NOT NULL DEFAULT 0, killed numeric NOT NULL DEFAULT 0, \
                    last_user_input_time datetime NOT NULL, \
                    last_user_input_step_index integer NOT NULL DEFAULT -1, \
                    app_data_dir text NOT NULL DEFAULT '', raw_summary blob, \
                    group_id text NOT NULL DEFAULT '');",
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO conversation_summaries (conversation_id, title, preview, \
                    last_modified_time, workspace_uris, last_user_input_time) \
                 VALUES ('s1', 'Fixture Session', 'Fixture Session', \
                    '2026-12-09 06:10:33.3894531+00:00', \
                    '[\"file:///e%3A/wan\"]', '2026-12-09 06:00:00+00:00')",
                [],
            )
            .unwrap();

        // 会话库：用户输入 + 规划回复 + 一个 run_command 工具步
        let session_db = dir.path().join(CONVERSATIONS_DIR).join("s1.db");
        let connection = Connection::open(&session_db).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, \
                    status integer NOT NULL DEFAULT 0, step_payload blob);",
            )
            .unwrap();

        let user_inner = pb_bytes_field(2, b"hello");
        let mut user = pb_varint_field(1, STEP_USER_INPUT);
        user.extend(pb_bytes_field(19, &user_inner));

        let planner_inner = pb_bytes_field(1, b"hi there");
        let mut planner = pb_varint_field(1, STEP_PLANNER_RESPONSE);
        planner.extend(pb_bytes_field(20, &planner_inner));

        let tool_name = {
            let mut tool = pb_bytes_field(1, b"call-1");
            tool.extend(pb_bytes_field(2, b"run_command"));
            tool
        };
        let mut meta = pb_bytes_field(4, &tool_name);
        meta = pb_bytes_field(5, &meta);
        let leaf = {
            let mut node = pb_bytes_field(1, b"ls");
            node.extend(pb_bytes_field(2, b"e:/wan"));
            node.extend(pb_bytes_field(4, b"a.txt\nb.txt"));
            node
        };
        let nested = pb_bytes_field(3, &leaf);
        let root = pb_bytes_field(2, &nested);
        let mut tool_step = pb_varint_field(1, 132);
        tool_step.extend(meta);
        tool_step.extend(pb_bytes_field(140, &root));

        for (index, step_type, payload) in [
            (0i64, STEP_USER_INPUT, user),
            (1, STEP_PLANNER_RESPONSE, planner),
            (2, 132, tool_step),
        ] {
            connection
                .execute(
                    "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?1, ?2, 3, ?3)",
                    rusqlite::params![index, step_type as i64, payload],
                )
                .unwrap();
        }
        drop(connection);

        // hub 汇总缓存里同时有 s1（待删）与 s2（应保留）
        fs::write(dir.path().join(HUB_SUMMARIES), hub_fixture(&["s1", "s2"])).unwrap();
        let brain = dir.path().join(BRAIN_DIR).join("s1");
        fs::create_dir_all(&brain).unwrap();
        fs::write(brain.join("notes.txt"), b"scratch").unwrap();
        fs::create_dir_all(dir.path().join(CHAPTER_TITLES_DIR)).unwrap();
        fs::write(dir.path().join(CHAPTER_TITLES_DIR).join("s1.pb"), b"titles").unwrap();
        dir
    }

    /// 顶层 `repeated` 条目，每条目首字段为会话 ID。
    fn hub_fixture(ids: &[&str]) -> Vec<u8> {
        let mut out = Vec::new();
        for id in ids {
            let mut entry = pb_bytes_field(1, id.as_bytes());
            entry.extend(pb_bytes_field(2, b"meta"));
            out.extend(pb_bytes_field(1, &entry));
        }
        out
    }

    fn hub_ids(bytes: &[u8]) -> Vec<String> {
        parse_pb(bytes)
            .into_iter()
            .filter_map(|field| match field.value {
                PbValue::Bytes(body) if field.number == 1 => pb_string(&parse_pb(body), 1),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn scans_summaries_and_marks_present_sessions() {
        let home = fixture_home();
        let sessions = scan_sessions_in(home.path());
        assert_eq!(sessions.len(), 1);
        let session = &sessions[0];
        assert_eq!(session.session_id, "s1");
        assert_eq!(session.title.as_deref(), Some("Fixture Session"));
        assert_eq!(session.project_dir.as_deref(), Some("e:\\wan"));
        assert!(!session.residual);
        assert_eq!(
            session.last_active_at,
            parse_native_timestamp("2026-12-09 06:10:33.3894531+00:00")
        );
    }

    #[test]
    fn loads_user_assistant_and_tool_messages() {
        let home = fixture_home();
        let path = home.path().join(CONVERSATIONS_DIR).join("s1.db");
        let messages = load_messages(&path).unwrap();
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[0].role, "user");
        assert_eq!(messages[0].content, "hello");
        assert_eq!(messages[1].role, "assistant");
        assert_eq!(messages[1].content, "hi there");
        assert_eq!(messages[2].role, "tool");
        match &messages[2].blocks[0] {
            SessionBlock::ToolCall {
                raw_name, title, ..
            } => {
                assert_eq!(raw_name, "run_command");
                assert_eq!(title, "ls");
            }
            other => panic!("unexpected block: {other:?}"),
        }
        match &messages[2].blocks[1] {
            SessionBlock::ToolResult { preview, .. } => assert!(preview.contains("a.txt")),
            other => panic!("unexpected block: {other:?}"),
        }
    }

    #[test]
    fn transcript_sources_cover_the_wal_sidecar() {
        let db = PathBuf::from("C:/Users/x/.gemini/antigravity/conversations/s1.db");
        let sources = transcript_sources(&db).unwrap();
        assert_eq!(sources.len(), 2);
        assert_eq!(sources[0].0, db);
        assert!(sources[1].0.to_string_lossy().ends_with("s1.db-wal"));
    }

    #[test]
    fn deletes_session_database_and_index_row() {
        let home = fixture_home();
        let path = home.path().join(CONVERSATIONS_DIR).join("s1.db");
        assert!(delete_session(home.path(), &path, "s1").unwrap());
        assert!(!path.exists());
        assert!(scan_sessions_in(home.path()).is_empty());
    }

    #[test]
    fn accepts_canonicalized_root_with_raw_session_path() {
        // 删除入口会先 canonicalize 根（Windows 上带 `\\?\` 前缀），而会话路径来自
        // 扫描期的原始形态；两者必须被认成同一个会话。
        let home = fixture_home();
        let path = home.path().join(CONVERSATIONS_DIR).join("s1.db");
        let canonical_root = home.path().canonicalize().unwrap();
        preflight_delete(&canonical_root, &path, "s1").expect("canonical root should match");
        assert!(delete_session(&canonical_root, &path, "s1").unwrap());
        assert!(!path.exists());
    }

    #[test]
    fn rejects_session_paths_outside_the_expected_layout() {
        let home = fixture_home();
        let stray = home.path().join("stray.db");
        fs::write(&stray, b"x").unwrap();
        let error = preflight_delete(home.path(), &stray, "s1").unwrap_err();
        assert!(error.contains("存储布局"), "unexpected error: {error}");
    }

    #[test]
    fn strips_only_the_target_hub_entry() {
        let bytes = hub_fixture(&["s1", "s2"]);
        let updated = strip_hub_entry(&bytes, "s1").expect("entry found");
        assert_eq!(hub_ids(&updated), vec!["s2".to_string()]);
        assert!(strip_hub_entry(&bytes, "missing").is_none());
        assert!(strip_hub_entry(&[0xff, 0xff], "s1").is_none());
        // 超大长度 varint 不能发生整数溢出 panic
        assert!(strip_hub_entry(
            &[0x0a, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f],
            "s1"
        )
        .is_none());
    }

    #[test]
    fn cleanup_removes_hub_entry_brain_and_chapter_title() {
        let home = fixture_home();
        let path = home.path().join(CONVERSATIONS_DIR).join("s1.db");
        assert!(delete_session(home.path(), &path, "s1").unwrap());
        let hub = fs::read(home.path().join(HUB_SUMMARIES)).unwrap();
        assert_eq!(hub_ids(&hub), vec!["s2".to_string()]);
        assert!(!home.path().join(BRAIN_DIR).join("s1").exists());
        assert!(!home.path().join(CHAPTER_TITLES_DIR).join("s1.pb").exists());
    }

    #[test]
    fn keeps_session_database_when_the_index_cannot_be_cleaned() {
        // 索引库损坏时绝不能先删会话库：那会留下「列表里有、点开转圈」的幽灵条目。
        let home = fixture_home();
        let path = home.path().join(CONVERSATIONS_DIR).join("s1.db");
        fs::write(home.path().join(SUMMARIES_DB), b"not a database").unwrap();
        assert!(delete_session(home.path(), &path, "s1").is_err());
        assert!(
            path.exists(),
            "session database must survive a failed index cleanup"
        );
    }

    #[test]
    fn keeps_session_database_when_hub_summary_cannot_be_cleaned() {
        // hub 汇总缓存不可读/不可写时同样不能先删会话库。
        let home = fixture_home();
        let path = home.path().join(CONVERSATIONS_DIR).join("s1.db");
        let hub_path = home.path().join(HUB_SUMMARIES);
        fs::remove_file(&hub_path).unwrap();
        fs::create_dir(&hub_path).unwrap();
        assert!(delete_session(home.path(), &path, "s1").is_err());
        assert!(
            path.exists(),
            "session database must survive a failed hub summary cleanup"
        );
    }
}
