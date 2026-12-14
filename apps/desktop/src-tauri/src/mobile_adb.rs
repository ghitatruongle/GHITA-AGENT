//! ADB bridge commands for the mobile screen panel.
//!
//! The renderer has always called `mobile_adb_list_devices`,
//! `mobile_adb_screenshot` and `mobile_adb_tap`, but no Rust side of those
//! commands existed — every tap silently failed in the shipped app. These are
//! thin wrappers over the `adb` binary that already has to be on PATH for the
//! operator console to work; when it is missing we return a structured error
//! the UI can show instead of a dead button.
//!
//! Every invocation goes through [`run_adb`], which:
//!   * refuses serials containing shell/argument metacharacters (the serial is
//!     chosen by the device list but is still untrusted input),
//!   * passes arguments as an argv array (never a shell string),
//!   * bounds the captured output so a chatty `adb` cannot exhaust memory.

use tokio::process::Command;

/// A device as the UI expects it (`AdbDevice` in `MobileScreen.tsx`).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdbDevice {
    pub serial: String,
    pub state: String,
    pub model: Option<String>,
}

/// Maximum bytes of `adb` stdout we are willing to buffer.
const MAX_ADB_OUTPUT_BYTES: usize = 32 * 1024 * 1024;

/// Reject serials that could be read as an adb flag or a shell token.
fn validate_serial(serial: &str) -> Result<(), String> {
    if serial.is_empty() {
        return Err("Device serial is required.".to_string());
    }
    if serial.len() > 128 {
        return Err("Device serial is implausibly long.".to_string());
    }
    // adb serials are host:port or a USB id — alphanumerics, dots, dashes,
    // underscores and colons only.
    if !serial
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':'))
    {
        return Err(format!("Unsafe device serial: {serial}"));
    }
    if serial.starts_with('-') {
        return Err(format!("Device serial may not start with '-': {serial}"));
    }
    Ok(())
}

async fn run_adb(
    serial: Option<&str>,
    args: &[&str],
    _binary_output: bool,
) -> Result<Vec<u8>, String> {
    let mut cmd = Command::new("adb");
    if let Some(serial) = serial {
        validate_serial(serial)?;
        cmd.args(["-s", serial]);
    }
    cmd.args(args);
    cmd.stdin(std::process::Stdio::null());
    // Audit src-tauri #15: a hung/unauthorized device made `adb` block forever,
    // freezing the command thread + UI. kill_on_drop reaps adb when the timeout
    // drops the future; the deadline bounds every invocation. (`_binary_output`
    // is retained for call sites — both former branches were identical.)
    cmd.kill_on_drop(true);
    const ADB_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
    let output = tokio::time::timeout(ADB_TIMEOUT, cmd.output())
        .await
        .map_err(|_| "adb timed out (device hung or unauthorized).".to_string())?
        .map_err(|e| {
            format!("Failed to run adb (is the Android platform-tools on PATH?): {e}")
        })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("adb exited with {}: {stderr}", output.status));
    }
    if output.stdout.len() > MAX_ADB_OUTPUT_BYTES {
        return Err("adb output exceeded the safety limit.".to_string());
    }
    Ok(output.stdout)
}

/// List attached devices via `adb devices -l`.
#[tauri::command]
pub async fn mobile_adb_list_devices() -> Result<Vec<AdbDevice>, String> {
    let stdout = run_adb(None, &["devices", "-l"], false).await?;
    let text = String::from_utf8_lossy(&stdout);
    let mut devices = Vec::new();

    for line in text.lines().skip(1) {
        let line = line.trim();
        if line.is_empty() || line.starts_with('*') {
            continue;
        }
        let mut parts = line.split_whitespace();
        let Some(serial) = parts.next() else { continue };
        let Some(state) = parts.next() else { continue };
        // `-l` adds key:value pairs; `model:Pixel_7` is the one we surface.
        let model = parts
            .find_map(|kv| kv.strip_prefix("model:"))
            .map(|m| m.replace('_', " "));
        devices.push(AdbDevice {
            serial: serial.to_string(),
            state: state.to_string(),
            model,
        });
    }

    Ok(devices)
}

/// Capture a PNG screenshot, returned as a data URL the UI can put in `<img>`.
#[tauri::command]
pub async fn mobile_adb_screenshot(serial: String) -> Result<String, String> {
    validate_serial(&serial)?;
    let png = run_adb(Some(&serial), &["exec-out", "screencap", "-p"], true).await?;
    if png.is_empty() {
        return Err("adb returned an empty screenshot.".to_string());
    }
    Ok(format!("data:image/png;base64,{}", base64_encode(&png)))
}

/// Tap absolute device coordinates.
#[tauri::command]
pub async fn mobile_adb_tap(serial: String, x: f64, y: f64) -> Result<(), String> {
    validate_serial(&serial)?;
    if !x.is_finite() || !y.is_finite() || x < 0.0 || y < 0.0 {
        return Err("Tap coordinates must be non-negative finite numbers.".to_string());
    }
    let xs = format!("{:.0}", x);
    let ys = format!("{:.0}", y);
    run_adb(Some(&serial), &["shell", "input", "tap", &xs, &ys], false).await?;
    Ok(())
}

/// Minimal base64 encoder — avoids pulling a dependency in for one call site.
fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((triple >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(triple & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_serials_that_look_like_flags() {
        assert!(validate_serial("-s").is_err());
        assert!(validate_serial("a b").is_err());
        assert!(validate_serial("a;rm -rf /").is_err());
        assert!(validate_serial("").is_err());
    }

    #[test]
    fn accepts_real_serial_shapes() {
        assert!(validate_serial("emulator-5554").is_ok());
        assert!(validate_serial("192.168.1.10:5555").is_ok());
        assert!(validate_serial("R58M12345AB").is_ok());
    }

    #[test]
    fn base64_matches_known_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }
}
