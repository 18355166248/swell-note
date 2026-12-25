use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};

// 本地库和云端工作副本统一导出当前正文。只在临时目录新建文件，
// 不接收前端路径，避免覆盖原笔记或上一次交给 Agent 的快照。
#[tauri::command]
fn export_markdown_snapshot(content: String) -> Result<PathBuf, String> {
    use std::io::Write;

    let mut file = tempfile::Builder::new()
        .prefix("swell-note-")
        .suffix(".md")
        .tempfile()
        .map_err(|error| error.to_string())?;
    file.write_all(content.as_bytes())
        .map_err(|error| error.to_string())?;
    let (_, path) = file.keep().map_err(|error| error.to_string())?;
    Ok(path)
}

#[derive(Default)]
struct ExitSaveState(AtomicBool);

#[tauri::command]
fn complete_saved_exit(app: tauri::AppHandle, state: tauri::State<'_, ExitSaveState>) {
    // 只有前端保存闭环成功后才放行系统退出，防止 Cmd+Q 越过窗口关闭保护。
    state.0.store(true, Ordering::SeqCst);
    app.exit(0);
}

#[cfg(target_os = "macos")]
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
#[cfg(target_os = "macos")]
use objc2::rc::autoreleasepool;
#[cfg(target_os = "macos")]
use objc2_app_kit::{
    NSBitmapImageFileType, NSBitmapImageRep, NSPasteboard, NSPasteboardTypePNG,
    NSPasteboardTypeString, NSPasteboardTypeTIFF,
};
#[cfg(target_os = "macos")]
use objc2_foundation::{NSDictionary, NSString};

#[cfg(target_os = "ios")]
use objc2::{msg_send, rc::Retained, runtime::AnyObject};
#[cfg(target_os = "ios")]
use objc2_ui_kit::{UIScrollView, UIScrollViewContentInsetAdjustmentBehavior};

const CREDENTIAL_SERVICE: &str = "com.xmly.swell-note.webdav";
const SEARCH_INDEX_SCHEMA_VERSION: i64 = 1;
#[cfg(target_os = "macos")]
const MAX_CLIPBOARD_IMAGE_PIXELS: usize = 40_000_000;
#[cfg(target_os = "macos")]
const MAX_CLIPBOARD_PNG_BYTES: usize = 20 * 1024 * 1024;

struct CredentialStoreState {
    operation_lock: Mutex<()>,
    unavailable_reason: Option<String>,
    // 初始化成功不代表后续读写一定成功（如 Keychain 访问组变化），
    // 最近一次操作失败的具体错误留在这里，设置页据此给出系统错误码。
    last_error: Mutex<Option<String>>,
}

struct SearchIndexState {
    connection: Mutex<Connection>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchIndexEntry {
    content: String,
    note_id: String,
    path: String,
    tags: String,
    title: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CredentialStoreStatus {
    available: bool,
    store: &'static str,
    // 初始化失败原因透传给前端，正式版再现"读取失败"时不用拉设备日志也能定位。
    unavailable_reason: Option<String>,
    // 初始化成功后最近一次读写失败的具体错误（含系统错误码），操作成功后清除。
    last_error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchIndexStatus {
    cache_count: u64,
    database_size_bytes: u64,
    healthy: bool,
    indexed_notes: u64,
    schema_version: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ClipboardContent {
    text: Option<String>,
    png_base64: Option<String>,
}

#[tauri::command]
async fn read_clipboard_content() -> Result<ClipboardContent, String> {
    #[cfg(target_os = "macos")]
    {
        // 剪贴板后端可能同步等待系统服务；仅在用户粘贴时调用，并移出 WebView 命令线程。
        return tauri::async_runtime::spawn_blocking(|| {
            // 线程池工作线程没有 AppKit 事件循环，每次调用单独回收 TIFF/PNG 解码产生的临时对象。
            autoreleasepool(|_| read_macos_clipboard_content())
        })
        .await
        .map_err(|_| "读取系统剪贴板失败".to_string())?;
    }

    #[cfg(not(target_os = "macos"))]
    Ok(ClipboardContent {
        text: None,
        png_base64: None,
    })
}

#[cfg(target_os = "macos")]
fn read_macos_clipboard_content() -> Result<ClipboardContent, String> {
    let clipboard = NSPasteboard::generalPasteboard();
    // 这些类型常量由 AppKit 在进程生命周期内提供，静态地址有效且不可变。
    let text_type = unsafe { NSPasteboardTypeString };
    let png_type = unsafe { NSPasteboardTypePNG };
    let tiff_type = unsafe { NSPasteboardTypeTIFF };
    if let Some(value) = clipboard.stringForType(text_type) {
        let text = value.to_string();
        if !text.is_empty() {
            return Ok(ClipboardContent {
                text: Some(text),
                png_base64: None,
            });
        }
    }

    // 部分应用只提供 public.png，系统截图则常提供 TIFF；两种来源统一解码后再规范化输出。
    let Some(source_data) = clipboard
        .dataForType(png_type)
        .or_else(|| clipboard.dataForType(tiff_type))
    else {
        // 文本和图片格式均不可用是正常的空剪贴板状态，不应让一次粘贴变成错误提示。
        return Ok(ClipboardContent {
            text: None,
            png_base64: None,
        });
    };
    let png = normalize_clipboard_image(&source_data)?;

    Ok(ClipboardContent {
        text: None,
        png_base64: Some(BASE64_STANDARD.encode(png)),
    })
}

#[cfg(target_os = "macos")]
fn normalize_clipboard_image(source_data: &objc2_foundation::NSData) -> Result<Vec<u8>, String> {
    normalize_clipboard_image_with_limits(
        source_data,
        MAX_CLIPBOARD_IMAGE_PIXELS,
        MAX_CLIPBOARD_PNG_BYTES,
    )
}

#[cfg(target_os = "macos")]
fn normalize_clipboard_image_with_limits(
    source_data: &objc2_foundation::NSData,
    max_pixels: usize,
    max_png_bytes: usize,
) -> Result<Vec<u8>, String> {
    let image = NSBitmapImageRep::imageRepWithData(source_data)
        .ok_or_else(|| "剪贴板图片格式无法识别".to_string())?;
    let width =
        usize::try_from(image.pixelsWide()).map_err(|_| "剪贴板图片尺寸无效".to_string())?;
    let height =
        usize::try_from(image.pixelsHigh()).map_err(|_| "剪贴板图片尺寸无效".to_string())?;
    let pixel_count = width
        .checked_mul(height)
        .ok_or_else(|| "剪贴板图片尺寸无效".to_string())?;
    if width == 0 || height == 0 || pixel_count > max_pixels {
        return Err("剪贴板图片过大，无法粘贴".to_string());
    }
    let properties = NSDictionary::<NSString, objc2::runtime::AnyObject>::new();
    let png = unsafe {
        image.representationUsingType_properties(NSBitmapImageFileType::PNG, &properties)
    }
    .ok_or_else(|| "剪贴板图片转为 PNG 失败".to_string())?;
    if png.length() > max_png_bytes {
        return Err("剪贴板图片超过 20 MiB，无法粘贴".to_string());
    }
    Ok(png.to_vec())
}

#[tauri::command]
fn credential_store_status(state: tauri::State<CredentialStoreState>) -> CredentialStoreStatus {
    CredentialStoreStatus {
        available: state.unavailable_reason.is_none(),
        store: native_store_name(),
        unavailable_reason: state.unavailable_reason.clone(),
        last_error: state.last_error.lock().ok().and_then(|slot| slot.clone()),
    }
}

#[tauri::command]
fn save_webdav_password(
    state: tauri::State<CredentialStoreState>,
    account: String,
    password: String,
) -> Result<(), String> {
    let _guard = lock_credential_store(&state)?;
    match credential_entry(&account)?.set_password(&password) {
        Ok(()) => {
            clear_credential_error(&state);
            Ok(())
        }
        Err(error) => Err(record_credential_error(&state, error)),
    }
}

#[tauri::command]
fn load_webdav_password(
    state: tauri::State<CredentialStoreState>,
    account: String,
) -> Result<Option<String>, String> {
    let _guard = lock_credential_store(&state)?;
    match credential_entry(&account)?.get_password() {
        Ok(password) => {
            clear_credential_error(&state);
            Ok(Some(password))
        }
        Err(keyring_core::Error::NoEntry) => Ok(None),
        Err(error) => Err(record_credential_error(&state, error)),
    }
}

#[tauri::command]
fn delete_webdav_password(
    state: tauri::State<CredentialStoreState>,
    account: String,
) -> Result<(), String> {
    let _guard = lock_credential_store(&state)?;
    match credential_entry(&account)?.delete_credential() {
        Ok(()) | Err(keyring_core::Error::NoEntry) => {
            clear_credential_error(&state);
            Ok(())
        }
        Err(error) => Err(record_credential_error(&state, error)),
    }
}

fn lock_credential_store(state: &CredentialStoreState) -> Result<MutexGuard<'_, ()>, String> {
    if let Some(reason) = &state.unavailable_reason {
        return Err(format!("当前设备的系统安全存储不可用：{reason}"));
    }
    // Windows 凭据管理器对同一条目并发读写的顺序没有保证，所有操作统一串行化。
    state
        .operation_lock
        .lock()
        .map_err(|_| "系统安全存储暂时被占用".to_string())
}

fn credential_entry(account: &str) -> Result<keyring_core::Entry, String> {
    let normalized_account = account.trim().to_lowercase();
    if normalized_account.is_empty() {
        return Err("坚果云账号不能为空".to_string());
    }
    keyring_core::Entry::new(CREDENTIAL_SERVICE, &normalized_account).map_err(credential_error)
}

fn credential_error(error: keyring_core::Error) -> String {
    // 详细错误（含系统状态码）只进原生日志与 last_error，不返回给前端：
    // 前端错误会进日志上报，keyring 错误描述里可能带账号等敏感信息。
    eprintln!("credential store operation failed: {error:?}");
    "系统安全存储操作失败".to_string()
}

// 操作失败：进原生日志、记入 last_error 供设置页展示，返回给前端的仍是通用文案。
fn record_credential_error(state: &CredentialStoreState, error: keyring_core::Error) -> String {
    if let Ok(mut slot) = state.last_error.lock() {
        *slot = Some(error.to_string());
    }
    credential_error(error)
}

// 操作成功后清掉上一次失败的记录，避免陈旧错误码误导排查。
fn clear_credential_error(state: &CredentialStoreState) {
    if let Ok(mut slot) = state.last_error.lock() {
        *slot = None;
    }
}

#[tauri::command]
fn clear_note_search_index(
    state: tauri::State<SearchIndexState>,
    cache_id: String,
) -> Result<(), String> {
    let connection = state
        .connection
        .lock()
        .map_err(|_| "搜索索引暂时被占用".to_string())?;
    connection
        .execute(
            "DELETE FROM note_search WHERE cache_id = ?1",
            params![cache_id],
        )
        .map_err(search_index_error)?;
    Ok(())
}

#[tauri::command]
fn upsert_note_search_index(
    state: tauri::State<SearchIndexState>,
    cache_id: String,
    entries: Vec<SearchIndexEntry>,
) -> Result<(), String> {
    let mut connection = state
        .connection
        .lock()
        .map_err(|_| "搜索索引暂时被占用".to_string())?;
    let transaction = connection.transaction().map_err(search_index_error)?;
    // FTS5 不支持普通 UPSERT；同一事务中先删后插，任何失败都会保留上一版完整索引。
    for entry in entries {
        transaction
            .execute(
                "DELETE FROM note_search WHERE cache_id = ?1 AND note_id = ?2",
                params![cache_id, entry.note_id],
            )
            .map_err(search_index_error)?;
        transaction
            .execute(
                "INSERT INTO note_search(cache_id, note_id, title, path, content, tags) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![cache_id, entry.note_id, entry.title, entry.path, entry.content, entry.tags],
            )
            .map_err(search_index_error)?;
    }
    transaction.commit().map_err(search_index_error)
}

#[tauri::command]
fn search_note_index(
    state: tauri::State<SearchIndexState>,
    cache_id: String,
    query: String,
    limit: u32,
) -> Result<Vec<String>, String> {
    let match_query = build_match_query(&query);
    if match_query.is_empty() {
        return Ok(Vec::new());
    }
    let connection = state
        .connection
        .lock()
        .map_err(|_| "搜索索引暂时被占用".to_string())?;
    let mut results = search_note_ids(&connection, &cache_id, &match_query, limit)?;
    if results.len() < limit as usize {
        let mut seen = results.iter().cloned().collect::<HashSet<_>>();
        for note_id in search_note_ids_like(&connection, &cache_id, &query, limit)? {
            if results.len() >= limit as usize {
                break;
            }
            if seen.insert(note_id.clone()) {
                results.push(note_id);
            }
        }
    }
    Ok(results)
}

#[tauri::command]
fn get_search_index_status(
    state: tauri::State<SearchIndexState>,
) -> Result<SearchIndexStatus, String> {
    let connection = state
        .connection
        .lock()
        .map_err(|_| "搜索索引暂时被占用".to_string())?;
    search_index_status(&connection).map_err(search_index_error)
}

#[tauri::command]
fn rebuild_note_search_index(
    state: tauri::State<SearchIndexState>,
) -> Result<SearchIndexStatus, String> {
    let connection = state
        .connection
        .lock()
        .map_err(|_| "搜索索引暂时被占用".to_string())?;
    // Markdown 与 IndexedDB 快照才是事实来源；索引异常时清空可重建数据，比尝试保留损坏页更安全。
    connection
        .execute_batch("DROP TABLE IF EXISTS note_search;")
        .map_err(search_index_error)?;
    initialize_search_index(&connection).map_err(search_index_error)?;
    // VACUUM 失败不能让索引表处于缺失状态，因此必须在重建成功之后再压缩数据库。
    connection
        .execute_batch("VACUUM;")
        .map_err(search_index_error)?;
    search_index_status(&connection).map_err(search_index_error)
}

fn build_match_query(query: &str) -> String {
    query
        .split_whitespace()
        .filter(|token| !token.is_empty())
        .map(|token| format!("\"{}\"*", token.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" AND ")
}

fn search_note_ids(
    connection: &Connection,
    cache_id: &str,
    match_query: &str,
    limit: u32,
) -> Result<Vec<String>, String> {
    let mut statement = connection
        .prepare("SELECT note_id FROM note_search WHERE note_search MATCH ?1 AND cache_id = ?2 ORDER BY rank LIMIT ?3")
        .map_err(search_index_error)?;
    let rows = statement
        .query_map(params![match_query, cache_id, limit], |row| row.get(0))
        .map_err(search_index_error)?;
    rows.collect::<Result<Vec<String>, _>>()
        .map_err(search_index_error)
}

fn search_note_ids_like(
    connection: &Connection,
    cache_id: &str,
    query: &str,
    limit: u32,
) -> Result<Vec<String>, String> {
    let pattern = format!("%{}%", query.to_lowercase());
    let mut statement = connection
        .prepare(
            "SELECT note_id FROM note_search
             WHERE cache_id = ?1 AND (
               lower(title) LIKE ?2 OR lower(path) LIKE ?2 OR lower(content) LIKE ?2 OR lower(tags) LIKE ?2
             ) LIMIT ?3",
        )
        .map_err(search_index_error)?;
    let rows = statement
        .query_map(params![cache_id, pattern, limit], |row| row.get(0))
        .map_err(search_index_error)?;
    rows.collect::<Result<Vec<String>, _>>()
        .map_err(search_index_error)
}

fn search_index_error(_error: rusqlite::Error) -> String {
    // 查询内容和本地路径不进入跨层错误信息，避免搜索词被意外记录到前端日志。
    "SQLite 搜索索引操作失败".to_string()
}

fn initialize_search_index(connection: &Connection) -> Result<(), rusqlite::Error> {
    connection.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;",
    )?;
    let current_version: i64 = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if current_version > SEARCH_INDEX_SCHEMA_VERSION {
        return Err(rusqlite::Error::InvalidQuery);
    }
    if current_version < 1 {
        // 每个迁移只负责从上一版本前进一级，未来扩展字段时可继续追加版本分支。
        connection.execute_batch(
            "CREATE VIRTUAL TABLE IF NOT EXISTS note_search USING fts5(
           cache_id UNINDEXED,
           note_id UNINDEXED,
           title,
           path,
           content,
           tags,
           tokenize = 'unicode61'
         );
         PRAGMA user_version = 1;",
        )?;
    }
    Ok(())
}

fn search_index_status(connection: &Connection) -> Result<SearchIndexStatus, rusqlite::Error> {
    let check: String = connection.query_row("PRAGMA quick_check", [], |row| row.get(0))?;
    let schema_version = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    let indexed_notes: i64 =
        connection.query_row("SELECT count(*) FROM note_search", [], |row| row.get(0))?;
    let cache_count: i64 = connection.query_row(
        "SELECT count(DISTINCT cache_id) FROM note_search",
        [],
        |row| row.get(0),
    )?;
    let page_count: i64 = connection.query_row("PRAGMA page_count", [], |row| row.get(0))?;
    let page_size: i64 = connection.query_row("PRAGMA page_size", [], |row| row.get(0))?;
    Ok(SearchIndexStatus {
        cache_count: cache_count.max(0) as u64,
        database_size_bytes: page_count.max(0).saturating_mul(page_size.max(0)) as u64,
        healthy: check.eq_ignore_ascii_case("ok") && schema_version == SEARCH_INDEX_SCHEMA_VERSION,
        indexed_notes: indexed_notes.max(0) as u64,
        schema_version,
    })
}

fn open_search_index(path: &Path) -> Result<Connection, rusqlite::Error> {
    match try_open_search_index(path) {
        Ok(connection) => Ok(connection),
        Err(_) => {
            // 搜索库不保存用户正文的唯一副本；保留损坏文件用于排查后创建空索引，启动不应被缓存损坏阻断。
            archive_corrupt_search_index(path);
            try_open_search_index(path)
        }
    }
}

fn try_open_search_index(path: &Path) -> Result<Connection, rusqlite::Error> {
    let connection = Connection::open(path)?;
    initialize_search_index(&connection)?;
    if !search_index_status(&connection)?.healthy {
        return Err(rusqlite::Error::InvalidQuery);
    }
    Ok(connection)
}

fn archive_corrupt_search_index(path: &Path) {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or_default();
    let backup_path = PathBuf::from(format!("{}.corrupt-{timestamp}", path.display()));
    let _ = fs::rename(path, backup_path);
    for suffix in ["-wal", "-shm"] {
        let _ = fs::remove_file(PathBuf::from(format!("{}{suffix}", path.display())));
    }
}

fn initialize_native_credential_store() -> Result<(), keyring_core::Error> {
    #[cfg(target_os = "macos")]
    keyring_core::set_default_store(apple_native_keyring_store::keychain::Store::new()?);
    #[cfg(target_os = "ios")]
    keyring_core::set_default_store(apple_native_keyring_store::protected::Store::new()?);
    #[cfg(target_os = "windows")]
    keyring_core::set_default_store(windows_native_keyring_store::Store::new()?);
    #[cfg(target_os = "linux")]
    keyring_core::set_default_store(zbus_secret_service_keyring_store::Store::new()?);
    #[cfg(target_os = "android")]
    keyring_core::set_default_store(android_native_keyring_store::Store::new()?);
    Ok(())
}

fn native_store_name() -> &'static str {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    return "Apple Keychain";
    #[cfg(target_os = "windows")]
    return "Windows Credential Manager";
    #[cfg(target_os = "android")]
    return "Android Keystore";
    #[cfg(target_os = "linux")]
    return "Secret Service";
    #[allow(unreachable_code)]
    "System Credential Store"
}

// iOS 的 WKWebView 默认按安全区自动调整内边距，布局视口会比窗口矮掉上下安全区之和（iPhone 上约 96pt）。
// 页面里贴着视口底部的编辑工具栏因此悬在屏幕上方一大截，键盘收起后也回不到底边。
// 关掉自动调整让布局视口铺满窗口，安全区继续由页面自己的 env(safe-area-inset-*) 负责。
#[cfg(target_os = "ios")]
fn stretch_webview_over_safe_area(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let _ = window.with_webview(|webview| unsafe {
        let scroll_view: Retained<UIScrollView> =
            msg_send![webview.inner() as *mut AnyObject, scrollView];
        scroll_view
            .setContentInsetAdjustmentBehavior(UIScrollViewContentInsetAdjustmentBehavior::Never);
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 安全存储初始化失败不能阻断笔记启动；前端会降级为每次手动输入应用密码。
    let credential_store_state = CredentialStoreState {
        operation_lock: Mutex::new(()),
        last_error: Mutex::new(None),
        unavailable_reason: initialize_native_credential_store()
            .err()
            .map(|error| error.to_string()),
    };
    tauri::Builder::default()
        .setup(|app| {
            let data_directory = app.path().app_data_dir()?;
            fs::create_dir_all(&data_directory)?;
            let connection = open_search_index(&data_directory.join("note-search.sqlite3"))?;
            app.manage(SearchIndexState {
                connection: Mutex::new(connection),
            });
            #[cfg(desktop)]
            app.handle()
                .plugin(tauri_plugin_updater::Builder::new().build())?;
            #[cfg(target_os = "ios")]
            stretch_webview_over_safe_area(app.handle());
            Ok(())
        })
        .manage(credential_store_state)
        .manage(ExitSaveState::default())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            export_markdown_snapshot,
            read_clipboard_content,
            credential_store_status,
            save_webdav_password,
            load_webdav_password,
            delete_webdav_password,
            clear_note_search_index,
            upsert_note_search_index,
            search_note_index,
            get_search_index_status,
            rebuild_note_search_index,
            complete_saved_exit,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            #[cfg(desktop)]
            if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                // 最后一个窗口已关闭时，前端关闭保护已完成；保留窗口的系统退出则先请求落盘。
                if app.get_webview_window("main").is_some()
                    && code != Some(tauri::RESTART_EXIT_CODE)
                    && !app.state::<ExitSaveState>().0.load(Ordering::SeqCst)
                {
                    api.prevent_exit();
                    let _ = app.emit("swell:request-saved-exit", ());
                }
            }
            #[cfg(mobile)]
            let _ = (app, event);
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markdown_snapshots_are_independent_and_readable() {
        let first = export_markdown_snapshot("中文\n# 正文".into()).unwrap();
        let second = export_markdown_snapshot(String::new()).unwrap();
        assert!(first.is_absolute() && first.extension().unwrap() == "md");
        assert_ne!(first, second);
        assert_eq!(fs::read_to_string(&first).unwrap(), "中文\n# 正文");
        assert_eq!(fs::read_to_string(&second).unwrap(), "");
        fs::remove_file(first).unwrap();
        fs::remove_file(second).unwrap();
    }

    #[cfg(target_os = "macos")]
    const ONE_PIXEL_PNG_BASE64: &str =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

    #[cfg(target_os = "macos")]
    fn one_pixel_png_data() -> objc2::rc::Retained<objc2_foundation::NSData> {
        let bytes = BASE64_STANDARD
            .decode(ONE_PIXEL_PNG_BASE64)
            .expect("decode embedded PNG fixture");
        objc2_foundation::NSData::with_bytes(&bytes)
    }

    #[cfg(target_os = "macos")]
    fn assert_one_pixel_png(bytes: &[u8]) {
        let data = objc2_foundation::NSData::with_bytes(bytes);
        let image = NSBitmapImageRep::imageRepWithData(&data).expect("decode normalized PNG");
        assert_eq!(image.pixelsWide(), 1);
        assert_eq!(image.pixelsHigh(), 1);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn clipboard_image_normalizer_accepts_png_and_tiff() {
        autoreleasepool(|_| {
            let png_fixture = one_pixel_png_data();
            let normalized_png = normalize_clipboard_image(&png_fixture).expect("normalize PNG");
            assert_one_pixel_png(&normalized_png);

            let image = NSBitmapImageRep::imageRepWithData(&png_fixture).expect("decode fixture");
            let properties = NSDictionary::<NSString, objc2::runtime::AnyObject>::new();
            let tiff_fixture = unsafe {
                image.representationUsingType_properties(NSBitmapImageFileType::TIFF, &properties)
            }
            .expect("encode TIFF fixture");
            let normalized_tiff = normalize_clipboard_image(&tiff_fixture).expect("normalize TIFF");
            assert_one_pixel_png(&normalized_tiff);
        });
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn clipboard_image_normalizer_rejects_invalid_data_and_limits() {
        autoreleasepool(|_| {
            let invalid = objc2_foundation::NSData::with_bytes(b"not an image");
            assert_eq!(
                normalize_clipboard_image(&invalid).unwrap_err(),
                "剪贴板图片格式无法识别"
            );

            let png_fixture = one_pixel_png_data();
            assert_eq!(
                normalize_clipboard_image_with_limits(&png_fixture, 0, usize::MAX).unwrap_err(),
                "剪贴板图片过大，无法粘贴"
            );
            assert_eq!(
                normalize_clipboard_image_with_limits(&png_fixture, 1, 0).unwrap_err(),
                "剪贴板图片超过 20 MiB，无法粘贴"
            );
        });
    }

    #[test]
    fn sqlite_fts_index_supports_cache_isolation_and_prefix_search() {
        let connection = Connection::open_in_memory().expect("open sqlite");
        initialize_search_index(&connection).expect("initialize fts");
        connection
            .execute(
                "INSERT INTO note_search(cache_id, note_id, title, path, content, tags) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params!["vault-a", "note-1", "周报", "工作/周报.md", "本周完成 SQLite 索引", "工作"],
            )
            .expect("insert note");
        connection
            .execute(
                "INSERT INTO note_search(cache_id, note_id, title, path, content, tags) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params!["vault-b", "note-2", "周报", "其他/周报.md", "不应跨库命中", "工作"],
            )
            .expect("insert other vault");

        let ids = search_note_ids(&connection, "vault-a", &build_match_query("SQLite"), 20)
            .expect("search notes");
        assert_eq!(ids, vec!["note-1"]);
        let substring_ids = search_note_ids_like(&connection, "vault-a", "完成", 20)
            .expect("search chinese substring");
        assert_eq!(substring_ids, vec!["note-1"]);
    }

    #[test]
    fn sqlite_index_reports_health_and_can_rebuild() {
        let connection = Connection::open_in_memory().expect("open sqlite");
        initialize_search_index(&connection).expect("initialize fts");
        connection
            .execute(
                "INSERT INTO note_search(cache_id, note_id, title, path, content, tags) VALUES ('a', '1', '标题', 'a.md', '正文', '')",
                [],
            )
            .expect("insert note");
        let status = search_index_status(&connection).expect("read status");
        assert!(status.healthy);
        assert_eq!(status.indexed_notes, 1);
        assert_eq!(status.cache_count, 1);
        assert_eq!(status.schema_version, SEARCH_INDEX_SCHEMA_VERSION);
    }
}

/// Tauri Mobile 当前不会为第三方 Android 凭据库初始化 ndk-context；
/// MainActivity 会在启动 Rust 后端前调用此 JNI 入口。
#[cfg(target_os = "android")]
#[allow(non_snake_case)]
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_xmly_swell_1note_MainActivity_initNdkContext(
    env: jni::JNIEnv,
    _class: jni::objects::JObject,
    context: jni::objects::JObject,
) {
    use std::ffi::c_void;
    use std::sync::OnceLock;

    use jni::objects::GlobalRef;

    static CONTEXT: OnceLock<Option<GlobalRef>> = OnceLock::new();
    CONTEXT.get_or_init(|| match env.new_global_ref(&context) {
        Ok(reference) => {
            let vm = env.get_java_vm().expect("Android Java VM unavailable");
            unsafe {
                ndk_context::initialize_android_context(
                    vm.get_java_vm_pointer() as *mut c_void,
                    reference.as_obj().as_raw() as _,
                );
            }
            Some(reference)
        }
        Err(_) => None,
    });
}
