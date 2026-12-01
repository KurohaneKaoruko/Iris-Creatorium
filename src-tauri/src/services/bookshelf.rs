//! 书架域：作品条目、书架/选择器状态、外部项目记录与最近工作区。

use crate::app_data;
use crate::app_settings;
use super::workspace::{canonicalize_path, init_novel_workspace, managed_dir, replace_file};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

static WORK_META_WRITE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectKind {
  #[default]
  Novel,
  Screenplay,
}

#[derive(Serialize, Clone)]
pub struct ProjectItem {
  pub name: String,
  pub path: String,
  pub source: String,
  pub is_valid_workspace: bool,
  pub last_opened_at: Option<i64>,
  pub description: Option<String>,
  pub kind: ProjectKind,
  pub chapters_count: u32,
  pub scenes_count: u32,
  pub total_words: u32,
  pub updated_at: Option<i64>,
}

#[derive(Serialize, Clone)]
pub struct ProjectPickerState {
  pub default_root: String,
  pub default_projects: Vec<ProjectItem>,
  pub external_projects: Vec<ProjectItem>,
  pub last_workspace: Option<String>,
  pub launch_mode: app_settings::LaunchMode,
}

#[derive(Serialize, Deserialize, Default)]
pub(crate) struct ExternalProjectsStore {
  #[serde(default)]
  pub(crate) projects: Vec<ExternalProjectRecord>,
}

#[derive(Serialize, Deserialize, Clone)]
pub(crate) struct ExternalProjectRecord {
  pub(crate) path: String,
  pub(crate) added_at: i64,
}

pub fn get_last_workspace() -> Result<Option<String>, String> {
  let path = last_workspace_path()?;
  if !path.exists() {
    return Ok(None);
  }
  let raw = fs::read_to_string(&path).map_err(|e| format!("read last workspace failed: {e}"))?;
  #[derive(Deserialize)]
  struct LastWorkspace {
    path: String,
  }
  let v: LastWorkspace = serde_json::from_str(&raw).map_err(|e| format!("parse last workspace failed: {e}"))?;
  let p = v.path.trim().to_string();
  if p.is_empty() {
    return Ok(None);
  }
  if !Path::new(&p).exists() {
    return Ok(None);
  }
  Ok(Some(p))
}

fn last_workspace_path() -> Result<PathBuf, String> {
  app_data::state_file_path("last_workspace.json")
}

pub(crate) fn save_last_workspace(root: &Path) -> Result<(), String> {
  let path = last_workspace_path()?;
  if let Some(parent) = path.parent() {
    fs::create_dir_all(parent).map_err(|e| format!("create last workspace dir failed: {e}"))?;
  }
  let payload = serde_json::json!({ "path": root.to_string_lossy().to_string() }).to_string();
  fs::write(path, payload).map_err(|e| format!("write last workspace failed: {e}"))
}

fn external_projects_path() -> Result<PathBuf, String> {
  app_data::state_file_path("external_projects.json")
}

fn load_external_projects() -> Result<Vec<ExternalProjectRecord>, String> {
  let path = external_projects_path()?;
  if !path.exists() {
    return Ok(Vec::new());
  }
  let raw = fs::read_to_string(&path).map_err(|e| format!("read external projects failed: {e}"))?;
  let parsed = serde_json::from_str::<ExternalProjectsStore>(&raw)
    .map_err(|e| format!("parse external projects failed: {e}"))?;
  Ok(parsed.projects)
}

fn save_external_projects(records: &[ExternalProjectRecord]) -> Result<(), String> {
  let path = external_projects_path()?;
  if let Some(parent) = path.parent() {
    fs::create_dir_all(parent).map_err(|e| format!("create external projects dir failed: {e}"))?;
  }
  let payload = ExternalProjectsStore {
    projects: records.to_vec(),
  };
  let raw = serde_json::to_string_pretty(&payload).map_err(|e| format!("serialize external projects failed: {e}"))?;
  fs::write(path, raw).map_err(|e| format!("write external projects failed: {e}"))
}

fn default_projects_root() -> Result<PathBuf, String> {
  Ok(app_data::storage_root_dir()?.join("projects"))
}

fn is_valid_workspace_root(path: &Path) -> bool {
  project_kind(path) == ProjectKind::Screenplay
    || path.join("concept").is_dir() || path.join("outline").is_dir() || path.join("stories").is_dir()
}

pub(crate) fn work_meta_path(root: &Path) -> PathBuf {
  root.join(".novel").join("work.json")
}

fn read_work_meta(root: &Path) -> Option<serde_json::Value> {
  let raw = fs::read_to_string(work_meta_path(root)).ok()?;
  serde_json::from_str(&raw).ok()
}

fn kind_from_meta(meta: Option<&serde_json::Value>) -> ProjectKind {
  match meta.and_then(|v| v.get("kind")).and_then(|v| v.as_str()) {
    Some("screenplay") => ProjectKind::Screenplay,
    _ => ProjectKind::Novel,
  }
}

pub(crate) fn project_kind(root: &Path) -> ProjectKind {
  kind_from_meta(read_work_meta(root).as_ref())
}

fn work_description(meta: Option<&serde_json::Value>) -> Option<&str> {
  meta.and_then(|v| v.get("description")).and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty())
}

fn write_work_description(root: &Path, description: Option<String>) -> Result<(), String> {
  let _guard = WORK_META_WRITE_LOCK.lock().map_err(|_| "work metadata write lock is poisoned")?;
  let meta_path = work_meta_path(root);
  managed_dir(root, &[".novel"], true)?;
  // 不得用只含简介的对象覆盖作品类型或其它未知版本的字段。
  let mut payload = match fs::read_to_string(&meta_path) {
    Ok(raw) => serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(&raw)
      .map_err(|e| format!("parse work meta failed (not overwritten): {e}"))?,
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => serde_json::Map::new(),
    Err(e) => return Err(format!("read work meta failed: {e}")),
  };
  payload.insert("description".into(), serde_json::json!(description));
  let raw = serde_json::to_string_pretty(&payload)
    .map_err(|e| format!("serialize work meta failed: {e}"))?;
  replace_file(&meta_path, raw.as_bytes(), || Ok(()))
}

/// Mirrors the web app's word-count convention: count non-whitespace
/// characters, which behaves sensibly for CJK manuscripts.
pub(crate) fn count_content_chars(text: &str) -> usize {
  text.chars().filter(|c| !c.is_whitespace()).count()
}

struct WorkStats {
  chapters_count: u32,
  total_words: u32,
  updated_at: Option<i64>,
}

fn scan_work_stats(root: &Path, kind: ProjectKind) -> WorkStats {
  let mut stats = WorkStats {
    chapters_count: 0,
    total_words: 0,
    updated_at: None,
  };
  let directory = match kind { ProjectKind::Novel => root.join("stories"), ProjectKind::Screenplay => root.join("scenes") };
  if kind == ProjectKind::Screenplay && !fs::symlink_metadata(&directory).is_ok_and(|m| m.is_dir()) {
    return stats;
  }
  let Ok(entries) = fs::read_dir(directory) else {
    return stats;
  };
  for entry in entries.flatten() {
    let path = entry.path();
    if kind == ProjectKind::Screenplay && (!entry.file_type().is_ok_and(|t| t.is_file()) || !super::screenplay::is_scene_file(&path)) {
      continue;
    }
    if kind == ProjectKind::Novel && !path.is_file() {
      continue;
    }
    let ext = path
      .extension()
      .and_then(|e| e.to_str())
      .map(|e| e.to_ascii_lowercase());
    if !matches!(ext.as_deref(), Some("md") | Some("markdown") | Some("txt")) {
      continue;
    }
    stats.chapters_count += 1;
    if let Ok(modified) = entry.metadata().and_then(|m| m.modified()) {
      if let Ok(ts) = modified.duration_since(std::time::UNIX_EPOCH) {
        let ts = ts.as_secs() as i64;
        let is_newer = match stats.updated_at {
          Some(current) => ts > current,
          None => true,
        };
        if is_newer {
          stats.updated_at = Some(ts);
        }
      }
    }
    if let Ok(content) = fs::read_to_string(&path) {
      stats.total_words += count_content_chars(&content) as u32;
    }
  }
  stats
}

fn to_project_item(path: &Path, source: &str, last_opened_at: Option<i64>) -> ProjectItem {
  let name = path
    .file_name()
    .map(|v| v.to_string_lossy().to_string())
    .unwrap_or_else(|| path.to_string_lossy().to_string());
  let meta = read_work_meta(path);
  let kind = kind_from_meta(meta.as_ref());
  let stats = scan_work_stats(path, kind);
  ProjectItem {
    name,
    path: path.to_string_lossy().to_string(),
    source: source.to_string(),
    is_valid_workspace: is_valid_workspace_root(path),
    last_opened_at,
    description: work_description(meta.as_ref()).map(str::to_owned),
    kind,
    chapters_count: if kind == ProjectKind::Novel { stats.chapters_count } else { 0 },
    scenes_count: if kind == ProjectKind::Screenplay { stats.chapters_count } else { 0 },
    total_words: stats.total_words,
    updated_at: stats.updated_at,
  }
}

fn list_default_projects(root: &Path) -> Result<Vec<ProjectItem>, String> {
  let mut projects: Vec<ProjectItem> = Vec::new();
  if !root.exists() {
    return Ok(projects);
  }
  for entry in fs::read_dir(root).map_err(|e| format!("read default projects failed: {e}"))? {
    let entry = entry.map_err(|e| format!("read default project entry failed: {e}"))?;
    let path = entry.path();
    if !path.is_dir() {
      continue;
    }
    let canonical = canonicalize_path(&path).unwrap_or(path);
    projects.push(to_project_item(&canonical, "default", None));
  }
  projects.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
  Ok(projects)
}

fn sanitize_project_folder_name(input: &str, kind: ProjectKind) -> String {
  let mut out = String::new();
  for ch in input.trim().chars() {
    let allowed = ch.is_ascii_alphanumeric()
      || ch == '-'
      || ch == '_'
      || ('\u{4E00}'..='\u{9FFF}').contains(&ch);
    if allowed {
      out.push(ch);
    } else if ch.is_whitespace() {
      out.push('-');
    }
  }
  let compact: String = out
    .split('-')
    .filter(|part| !part.is_empty())
    .collect::<Vec<_>>()
    .join("-").chars().take(72).collect();
  let upper = compact.to_ascii_uppercase();
  let windows_device = matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
    || (upper.len() == 4 && (upper.starts_with("COM") || upper.starts_with("LPT")) && matches!(upper.as_bytes()[3], b'1'..=b'9'));
  if compact.is_empty() {
    match kind { ProjectKind::Novel => "novel".into(), ProjectKind::Screenplay => "screenplay".into() }
  } else if windows_device {
    format!("作品-{compact}")
  } else {
    compact
  }
}

fn reserve_project_path(root: &Path, base_name: &str) -> Result<PathBuf, String> {
  let mut idx = 1usize;
  loop {
    let candidate = if idx == 1 {
      root.join(base_name)
    } else {
      root.join(format!("{base_name}-{idx:02}"))
    };
    match fs::create_dir(&candidate) {
      Ok(()) => return Ok(candidate),
      Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => idx += 1,
      Err(e) => return Err(format!("create project dir failed: {e}")),
    }
  }
}

fn parse_launch_mode(mode: &str) -> Result<app_settings::LaunchMode, String> {
  match mode.trim() {
    "picker" => Ok(app_settings::LaunchMode::Picker),
    "auto_last" => Ok(app_settings::LaunchMode::AutoLast),
    _ => Err("invalid launch mode".to_string()),
  }
}

pub fn get_project_picker_state() -> Result<ProjectPickerState, String> {
  let default_root = default_projects_root()?;
  let mut default_projects = list_default_projects(&default_root)?;
  let data_root = app_data::storage_root_dir()?;
  let exe = std::env::current_exe().ok();
  for legacy in crate::desktop::legacy_data_dirs(&data_root, exe.as_deref().and_then(|path| path.parent())) {
    let root = legacy.join("projects");
    if root.is_dir() {
      // 旧目录不可读时保留新书架可用，不让一个历史路径阻断整个启动页。
      if let Ok(projects) = list_default_projects(&root) {
        for project in projects {
          if !default_projects.iter().any(|known| known.path == project.path) { default_projects.push(project); }
        }
      }
    }
  }
  let settings = app_settings::load()?;
  let last_workspace = get_last_workspace()?;

  let mut seen_paths: HashSet<String> = HashSet::new();
  for item in &default_projects {
    seen_paths.insert(item.path.to_lowercase());
  }

  let mut external_projects: Vec<ProjectItem> = Vec::new();
  for record in load_external_projects()? {
    let path = PathBuf::from(&record.path);
    if !path.exists() || !path.is_dir() {
      continue;
    }
    let canonical = canonicalize_path(&path).unwrap_or(path);
    let path_key = canonical.to_string_lossy().to_lowercase();
    if seen_paths.contains(&path_key) {
      continue;
    }
    seen_paths.insert(path_key);
    external_projects.push(to_project_item(&canonical, "external", Some(record.added_at)));
  }
  external_projects.sort_by(|a, b| match (a.last_opened_at, b.last_opened_at) {
    (Some(a_ts), Some(b_ts)) => b_ts.cmp(&a_ts),
    _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
  });

  Ok(ProjectPickerState {
    default_root: default_root.to_string_lossy().to_string(),
    default_projects,
    external_projects,
    last_workspace,
    launch_mode: settings.launch_mode,
  })
}

pub fn create_novel_project(name: &str, description: Option<String>) -> Result<ProjectItem, String> {
  create_project(name, description, ProjectKind::Novel)
}

pub fn create_project(name: &str, description: Option<String>, kind: ProjectKind) -> Result<ProjectItem, String> {
  create_project_in(&default_projects_root()?, name, description, kind)
}

fn create_project_in(default_root: &Path, name: &str, description: Option<String>, kind: ProjectKind) -> Result<ProjectItem, String> {
  let trimmed = name.trim();
  if trimmed.is_empty() {
    return Err("project name is empty".to_string());
  }

  fs::create_dir_all(default_root).map_err(|e| format!("create default projects root failed: {e}"))?;

  let folder_name = sanitize_project_folder_name(trimmed, kind);
  let target_root = reserve_project_path(default_root, &folder_name)?;
  match kind {
    ProjectKind::Novel => init_novel_workspace(&target_root)?,
    ProjectKind::Screenplay => super::screenplay::init(&target_root)?,
  }

  let clean_description = description
    .map(|d| d.trim().to_string())
    .filter(|d| !d.is_empty());
  if clean_description.is_some() {
    write_work_description(&target_root, clean_description)?;
  }

  let canonical = canonicalize_path(&target_root).unwrap_or(target_root);
  Ok(to_project_item(
    &canonical,
    "default",
    Some(Utc::now().timestamp()),
  ))
}

pub fn remember_external_project(path: &str) -> Result<(), String> {
  let canonical = canonicalize_path(Path::new(path.trim()))?;
  let metadata = fs::metadata(&canonical).map_err(|e| format!("stat project path failed: {e}"))?;
  if !metadata.is_dir() {
    return Err("external project path must be a directory".to_string());
  }
  let canonical_str = canonical.to_string_lossy().to_string();
  let now = Utc::now().timestamp();

  let mut records = load_external_projects()?;
  if let Some(existing) = records
    .iter_mut()
    .find(|v| v.path.eq_ignore_ascii_case(&canonical_str))
  {
    existing.added_at = now;
  } else {
    records.push(ExternalProjectRecord {
      path: canonical_str,
      added_at: now,
    });
  }
  records.sort_by(|a, b| b.added_at.cmp(&a.added_at));
  save_external_projects(&records)
}

pub fn forget_external_project(path: &str) -> Result<(), String> {
  let trimmed = path.trim();
  if trimmed.is_empty() {
    return Ok(());
  }
  let canonical = canonicalize_path(Path::new(trimmed))
    .ok()
    .map(|v| v.to_string_lossy().to_string());
  let mut records = load_external_projects()?;
  records.retain(|v| {
    if let Some(canon) = &canonical {
      !v.path.eq_ignore_ascii_case(canon)
    } else {
      !v.path.eq_ignore_ascii_case(trimmed)
    }
  });
  save_external_projects(&records)
}

pub fn set_launch_mode(mode: &str) -> Result<(), String> {
  let mut settings = app_settings::load()?;
  settings.launch_mode = parse_launch_mode(mode)?;
  app_settings::save(&settings)
}

pub fn update_work_description(path: &str, description: Option<String>) -> Result<(), String> {
  let trimmed_path = path.trim();
  if trimmed_path.is_empty() {
    return Err("work path is empty".to_string());
  }
  let root = canonicalize_path(Path::new(trimmed_path))?;
  if !root.is_dir() {
    return Err("work path must be a directory".to_string());
  }
  let clean = description
    .map(|d| d.trim().to_string())
    .filter(|d| !d.is_empty());
  write_work_description(&root, clean)
}

/// 渲染工程概况（注入 Agent system prompt）：
/// 作品名 / 简介 / 目录约定 / 章节统计 / 设定与大纲文件清单（浅层，各取前若干项）。
/// 纯只读；任何读取失败都静默降级为空，绝不阻塞对话。
pub fn render_work_context(root: &std::path::Path) -> String {
  let name = root
    .file_name()
    .map(|v| v.to_string_lossy().to_string())
    .unwrap_or_else(|| root.to_string_lossy().to_string());
  let meta = read_work_meta(root);
  let kind = kind_from_meta(meta.as_ref());
  let mut lines = vec![format!("当前作品：{}", name)];
  if kind == ProjectKind::Screenplay {
    lines.push("作品类型：剧本。scenes/ 存放逐场剧本，concept/ 存放人物资料，outline/ 存放分场大纲。".into());
  }

  if let Some(desc) = work_description(meta.as_ref()) {
    lines.push(format!("作品简介：{}", desc));
  }

  // 浅层目录清单（最多 2 层，每目录最多 12 项）
  fn list_children(dir: &std::path::Path, depth: usize, out: &mut Vec<String>, prefix: &str) {
    if depth > 2 || out.len() > 60 {
      return;
    }
    let Ok(entries) = fs::read_dir(dir) else { return };
    let mut items: Vec<_> = entries.flatten().collect();
    items.sort_by_key(|e| e.file_name());
    let mut shown = 0usize;
    for entry in items {
      if shown >= 12 {
        out.push(format!("{prefix}…（更多未列出）"));
        break;
      }
      let name = entry.file_name().to_string_lossy().to_string();
      if name.starts_with('.') || name == "node_modules" || name == "target" {
        continue;
      }
      let is_dir = entry.path().is_dir();
      let rel = format!("{prefix}{}", name);
      if is_dir {
        out.push(format!("{rel}/"));
        list_children(&entry.path(), depth + 1, out, &format!("{rel}/"));
      } else {
        out.push(rel);
      }
      shown += 1;
    }
  }
  let mut tree: Vec<String> = Vec::new();
  list_children(root, 0, &mut tree, "");

  // 章节统计
  let stats = scan_work_stats(root, kind);
  if stats.chapters_count > 0 {
    lines.push(format!(
      "正文：{} {}，约 {} 字",
      stats.chapters_count,
      if kind == ProjectKind::Screenplay { "场" } else { "章" },
      stats.total_words
    ));
  }

  lines.push("目录结构：".to_string());
  lines.extend(tree.iter().map(|l| format!("  {l}")));
  if kind == ProjectKind::Novel {
    lines.push("以上为只读概况；写文件前仍应先用 fs_read_text 核对相关文件。".to_string());
  }
  lines.join("\n")
}

#[cfg(test)]
mod work_context_tests {
  use super::*;

  #[test]
  fn mixed_bookshelf_keeps_legacy_novels_and_screenplay_metadata_separate() {
    let root = std::env::temp_dir().join(format!("iris-mixed-work-{}", uuid::Uuid::new_v4()));
    let novel = create_project_in(&root, "同名作品", None, ProjectKind::Novel).unwrap();
    let script = create_project_in(&root, "同名作品", Some("原简介".into()), ProjectKind::Screenplay).unwrap();
    assert_ne!(novel.path, script.path);
    assert_eq!((novel.kind, novel.chapters_count, novel.scenes_count), (ProjectKind::Novel, 1, 0));
    assert_eq!((script.kind, script.chapters_count, script.scenes_count), (ProjectKind::Screenplay, 0, 1));
    let script_path = Path::new(&script.path);
    let meta = work_meta_path(script_path);
    fs::write(&meta, r#"{"kind":"screenplay","future_field":{"version":2}}"#).unwrap();
    update_work_description(&script.path, Some("新简介".into())).unwrap();
    let saved = read_work_meta(script_path).unwrap();
    assert_eq!(saved["kind"], "screenplay");
    assert_eq!(saved["description"], "新简介");
    assert_eq!(saved["future_field"]["version"], 2);
    assert!(!script_path.join("stories").exists());
    assert_eq!(list_default_projects(&root).unwrap().len(), 2);
    fs::remove_dir_all(root).unwrap();
  }

  #[test]
  fn render_work_context_lists_structure_and_stats() {
    let dir = std::env::temp_dir().join(format!("iris-creatorium-wctx-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("stories")).unwrap();
    fs::create_dir_all(dir.join("concept")).unwrap();
    fs::write(dir.join("stories/ch-0001.md"), "第一章 正文大约二十个字的内容。").unwrap();
    fs::write(dir.join("concept/主角.md"), "# 主角").unwrap();
    fs::write(dir.join(".hidden.md"), "x").unwrap();

    let ctx = render_work_context(&dir);
    assert!(ctx.contains("当前作品"), "must name the work");
    assert!(ctx.contains("stories/ch-0001.md"), "must list chapter file");
    assert!(ctx.contains("concept/主角.md"), "must list concept file");
    assert!(!ctx.contains(".hidden.md"), "must skip hidden files");
    assert!(ctx.contains("正文：1 章"), "must count chapters");

    let _ = fs::remove_dir_all(&dir);
  }

  #[test]
  fn render_work_context_empty_dir_is_safe() {
    let dir = std::env::temp_dir().join(format!("iris-creatorium-wctx-empty-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let ctx = render_work_context(&dir);
    assert!(ctx.contains("当前作品"));
    let _ = fs::remove_dir_all(&dir);
  }
}
