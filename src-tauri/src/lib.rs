mod mcp;
mod pdf_export;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  tauri::Builder::default()
    .manage(mcp::McpState::new())
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_fs::init())
    .plugin(tauri_plugin_opener::init())
    .invoke_handler(tauri::generate_handler![
      pdf_export::export_pdf,
      mcp::mcp_get_status,
      mcp::mcp_start,
      mcp::mcp_stop,
      mcp::mcp_regenerate_token,
      mcp::mcp_respond,
      mcp::mcp_write_output_file,
      mcp::mcp_focus_main_window,
      mcp::mcp_read_local_file,
      mcp::mcp_set_upload_dirs,
    ])
    .setup(|app| {
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }
      Ok(())
    })
    .run(tauri::generate_context!())
    .expect("error while running tauri application");
}
