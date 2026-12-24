//! Build-script support for baking an executable's own Windows resources.
//!
//! Every application shipped on the SDK needs the same two things inside its `.exe`: an icon
//! group for Explorer and the taskbar, and a VERSIONINFO block for property pages and
//! installers. The mechanism lives here, so a product's build script only declares *what* its
//! executable is — identity strings plus an optional resource script — while the version
//! numbers come from the Cargo package being built and nowhere else.
//!
//! Consume through `[build-dependencies]`. The module is plain `std` and only shells out to the
//! Windows SDK resource compiler (`rc.exe`).

use std::env;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Command;

/// English (United States), the conventional neutral language for VERSIONINFO.
pub const LANG_EN_US: u16 = 0x0409;
/// Simplified Chinese (PRC).
pub const LANG_ZH_CN: u16 = 0x0804;

/// Longest string the resource compiler accepts in a VERSIONINFO value.
const MAX_VALUE_CHARS: usize = 260;

/// Who the executable is. Each field becomes one VERSIONINFO string value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExeIdentity {
    /// Also names the generated files, so it must be a plain file stem.
    pub internal_name: String,
    pub original_filename: String,
    pub product_name: String,
    pub file_description: String,
    pub company_name: String,
    /// Empty omits the `LegalCopyright` value.
    pub legal_copyright: String,
    pub lang_id: u16,
}

/// One version in both forms VERSIONINFO needs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PackageVersion {
    /// `(major, minor, patch, build)` for the fixed `FILEVERSION` / `PRODUCTVERSION` fields.
    pub numeric: [u16; 4],
    /// The Cargo version text; a pre-release or build suffix only survives here.
    pub text: String,
}

/// Everything a build script declares about one executable.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExeResources {
    pub identity: ExeIdentity,
    pub version: PackageVersion,
}

impl ExeResources {
    /// Take the version from the Cargo package whose build script is running.
    pub fn from_cargo_package(identity: ExeIdentity) -> Result<Self, String> {
        let text = env::var("CARGO_PKG_VERSION")
            .map_err(|_| "CARGO_PKG_VERSION is not set; call this from a build script".to_string())?;
        Ok(Self { identity, version: PackageVersion { numeric: numeric_version(&text)?, text } })
    }
}

/// `1.2.3` becomes `[1, 2, 3, 0]`; a pre-release or build suffix only stays in the text.
pub fn numeric_version(text: &str) -> Result<[u16; 4], String> {
    let core = text.split(['-', '+']).next().unwrap_or("");
    let mut parts = core.split('.');
    let mut numeric = [0u16; 4];
    for slot in &mut numeric[..3] {
        let part = parts.next().ok_or_else(|| format!("version `{text}` needs major.minor.patch"))?;
        *slot = part.parse::<u16>().map_err(|_| {
            format!("version `{text}` has a non-numeric or out-of-range component `{part}`")
        })?;
    }
    if parts.next().is_some() {
        return Err(format!("version `{text}` has more than three numeric components"));
    }
    Ok(numeric)
}

/// Everything a build script has to do. `Ok(None)` means the target is not Windows and there is
/// nothing to embed. Any real failure is an error: an executable shipped without its icon or
/// version is a broken release, not a warning.
pub fn embed_for_target(script: Option<&Path>, identity: ExeIdentity) -> Result<Option<PathBuf>, String> {
    if env::var_os("CARGO_CFG_WINDOWS").is_none() {
        return Ok(None);
    }
    let resources = ExeResources::from_cargo_package(identity)?;
    let out_dir = PathBuf::from(env::var_os("OUT_DIR").ok_or("OUT_DIR is not set; call this from a build script")?);
    let res = compile(script, &resources, &out_dir)?;
    emit_link_arg(&res);
    Ok(Some(res))
}

/// Compile the resources into `out_dir` and return the `.res` to link in.
///
/// `script` is the application's own resource script (icon table, …); its relative paths resolve
/// against its directory. `None` embeds the VERSIONINFO block alone.
pub fn compile(script: Option<&Path>, resources: &ExeResources, out_dir: &Path) -> Result<PathBuf, String> {
    let app_script = match script {
        Some(path) => Some(std::fs::read_to_string(path).map_err(|error| format!("{}: {error}", path.display()))?),
        None => None,
    };
    let text = render_script(app_script.as_deref(), resources)?;
    std::fs::create_dir_all(out_dir).map_err(|error| format!("{}: {error}", out_dir.display()))?;
    let stem = &resources.identity.internal_name;
    let rc = out_dir.join(format!("{stem}.rc"));
    let res = out_dir.join(format!("{stem}.res"));
    std::fs::write(&rc, text).map_err(|error| format!("{}: {error}", rc.display()))?;
    let compiler = find_rc_exe().ok_or_else(|| {
        "the Windows SDK resource compiler rc.exe was not found (PATH, then Windows Kits\\10\\bin); \
         the executable cannot receive its icon and version"
            .to_string()
    })?;
    let working_dir = script.and_then(Path::parent).filter(|dir| !dir.as_os_str().is_empty()).unwrap_or(out_dir);
    let output = Command::new(&compiler)
        .arg("/nologo")
        .arg(format!("/fo{}", res.display()))
        .current_dir(working_dir)
        .arg(&rc)
        .output()
        .map_err(|error| format!("{}: {error}", compiler.display()))?;
    if !output.status.success() {
        let detail = [&output.stdout, &output.stderr]
            .iter()
            .filter(|bytes| !bytes.is_empty())
            .map(|bytes| String::from_utf8_lossy(bytes).trim_end().to_string())
            .collect::<Vec<_>>()
            .join("\n");
        return Err(format!("rc.exe failed with {}: {}\n{}", compiler.display(), output.status, detail));
    }
    if std::fs::metadata(&res).map(|meta| meta.len()).unwrap_or(0) == 0 {
        return Err(format!("rc.exe produced no resource file: {}", res.display()));
    }
    Ok(res)
}

/// Print the Cargo instruction that links the resource into the binaries of this package.
pub fn emit_link_arg(res: &Path) {
    println!("cargo:rustc-link-arg-bins={}", res.display());
}

/// Locate the Windows SDK resource compiler: `rc.exe` on `PATH` first, then the newest
/// `Windows Kits\10\bin\<version>\<host architecture>\rc.exe`.
pub fn find_rc_exe() -> Option<PathBuf> {
    rc_exe_on_path(&env::var_os("PATH").unwrap_or_default()).or_else(|| {
        let kits = env::var_os("ProgramFiles(x86)").or_else(|| env::var_os("ProgramFiles"))?;
        rc_exe_in_windows_kits(&PathBuf::from(kits).join("Windows Kits").join("10").join("bin"), host_arch())
    })
}

fn host_arch() -> &'static str {
    if cfg!(target_arch = "x86_64") {
        "x64"
    } else if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x86"
    }
}

/// The first `rc.exe` found in a `PATH`-shaped value.
pub fn rc_exe_on_path(path: &OsStr) -> Option<PathBuf> {
    env::split_paths(path).map(|dir| dir.join("rc.exe")).find(|candidate| candidate.is_file())
}

/// The newest `bin\<version>\<arch>\rc.exe` under a Windows Kits `bin` directory.
pub fn rc_exe_in_windows_kits(bin: &Path, arch: &str) -> Option<PathBuf> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(bin).ok()?.flatten() {
        let candidate = entry.path().join(arch).join("rc.exe");
        if candidate.is_file() {
            found.push((entry.file_name().to_string_lossy().to_string(), candidate));
        }
    }
    found.sort_by_key(|(version, _)| version_key(version));
    found.pop().map(|(_, path)| path)
}

/// `10.0.22621.0` outranks `10.0.9.1000` because every component compares numerically.
fn version_key(text: &str) -> Vec<u64> {
    text.split('.').map(|part| part.parse().unwrap_or(0)).collect()
}

/// The complete resource script: the application's script followed by one generated
/// VERSIONINFO block.
pub fn render_script(app_script: Option<&str>, resources: &ExeResources) -> Result<String, String> {
    let version = version_info_block(resources)?;
    let mut out = String::from(
        "// Compiled into the executable by crabpad_assets::exe_resources.\n#pragma code_page(65001)\n",
    );
    if let Some(script) = app_script {
        if defines_version_info(script) {
            return Err(
                "the application resource script must not define VERSIONINFO; the version comes from the Cargo package"
                    .to_string(),
            );
        }
        out.push_str(script);
        if !script.ends_with('\n') {
            out.push('\n');
        }
    }
    out.push_str(&version);
    Ok(out)
}

/// True when any line outside a `//` comment mentions VERSIONINFO. Scripts must not hide that
/// word inside a `/* */` comment.
fn defines_version_info(script: &str) -> bool {
    script.lines().any(|line| line.split("//").next().unwrap_or("").contains("VERSIONINFO"))
}

/// The VERSIONINFO block. `FILEOS` / `FILETYPE` are literals because the resource compiler runs
/// without the Windows SDK include path.
pub fn version_info_block(resources: &ExeResources) -> Result<String, String> {
    validate(resources)?;
    let [major, minor, patch, build] = resources.version.numeric;
    let mut lines = vec![
        "// Generated by crabpad_assets::exe_resources; the version comes from the Cargo package."
            .to_string(),
        "// FILEOS = VOS_NT_WINDOWS32, FILETYPE = VFT_APP.".to_string(),
        "1 VERSIONINFO".to_string(),
        format!("FILEVERSION     {major},{minor},{patch},{build}"),
        format!("PRODUCTVERSION  {major},{minor},{patch},{build}"),
        "FILEOS          0x00040004".to_string(),
        "FILETYPE        0x00000001".to_string(),
        "BEGIN".to_string(),
        "    BLOCK \"StringFileInfo\"".to_string(),
        "    BEGIN".to_string(),
        format!("        BLOCK \"{:04x}04b0\"", resources.identity.lang_id),
        "        BEGIN".to_string(),
    ];
    for (key, value) in string_values(resources) {
        lines.push(format!("            VALUE \"{key}\", \"{value}\""));
    }
    let copyright = &resources.identity.legal_copyright;
    if !copyright.trim().is_empty() {
        lines.push(format!("            VALUE \"LegalCopyright\", \"{copyright}\""));
    }
    lines.extend([
        "        END".to_string(),
        "    END".to_string(),
        "    BLOCK \"VarFileInfo\"".to_string(),
        "    BEGIN".to_string(),
        format!("        VALUE \"Translation\", 0x{:04x}, 1200", resources.identity.lang_id),
        "    END".to_string(),
        "END".to_string(),
    ]);
    let mut text = lines.join("\n");
    text.push('\n');
    Ok(text)
}

fn string_values(resources: &ExeResources) -> [(&'static str, &str); 7] {
    let identity = &resources.identity;
    [
        ("CompanyName", identity.company_name.as_str()),
        ("FileDescription", identity.file_description.as_str()),
        ("FileVersion", resources.version.text.as_str()),
        ("InternalName", identity.internal_name.as_str()),
        ("OriginalFilename", identity.original_filename.as_str()),
        ("ProductName", identity.product_name.as_str()),
        ("ProductVersion", resources.version.text.as_str()),
    ]
}

fn validate(resources: &ExeResources) -> Result<(), String> {
    let identity = &resources.identity;
    if identity.internal_name.is_empty()
        || !identity.internal_name.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
    {
        return Err(format!(
            "exe identity internal_name must be a plain file stem, got `{}`",
            identity.internal_name
        ));
    }
    for (key, value) in string_values(resources) {
        if value.trim().is_empty() {
            return Err(format!("exe identity {key} must not be empty"));
        }
        check_value(value)?;
    }
    if !identity.legal_copyright.trim().is_empty() {
        check_value(&identity.legal_copyright)?;
    }
    Ok(())
}

fn check_value(value: &str) -> Result<(), String> {
    if value.chars().count() > MAX_VALUE_CHARS {
        let head: String = value.chars().take(24).collect();
        return Err(format!(
            "exe identity value is longer than {MAX_VALUE_CHARS} characters and was truncated here: `{head}`"
        ));
    }
    if value.contains('"') || value.chars().any(char::is_control) {
        return Err("exe identity values must not contain quotes or control characters".to_string());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let base = std::env::var_os("CRABPAD_TEST_TMP")
            .or_else(|| std::env::var_os("CARGO_TARGET_TMPDIR"))
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let dir = base.join(format!(
            "exe-resources-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn identity() -> ExeIdentity {
        ExeIdentity {
            internal_name: "sample".into(),
            original_filename: "sample.exe".into(),
            product_name: "Sample".into(),
            file_description: "Sample host".into(),
            company_name: "Sample Ltd.".into(),
            legal_copyright: String::new(),
            lang_id: LANG_EN_US,
        }
    }

    fn resources(text: &str) -> ExeResources {
        ExeResources {
            identity: identity(),
            version: PackageVersion { numeric: numeric_version(text).unwrap(), text: text.into() },
        }
    }

    #[test]
    fn numeric_version_reads_three_components_and_keeps_suffixes_textual() {
        assert_eq!(numeric_version("0.1.0").unwrap(), [0, 1, 0, 0]);
        assert_eq!(numeric_version("1.2.3-beta.1+build.7").unwrap(), [1, 2, 3, 0]);
        assert_eq!(numeric_version("65535.65535.65535").unwrap(), [65535, 65535, 65535, 0]);
    }

    #[test]
    fn numeric_version_rejects_malformed_versions() {
        for text in ["", "1", "1.2", "1.2.3.4", "1.2.x", "1.2.65536", "1..3"] {
            assert!(numeric_version(text).is_err(), "expected `{text}` to be rejected");
        }
    }

    #[test]
    fn version_block_carries_the_cargo_version_in_both_forms() {
        let block = version_info_block(&resources("1.2.3-beta.1")).unwrap();
        assert!(block.contains("FILEVERSION     1,2,3,0"), "{block}");
        assert!(block.contains("PRODUCTVERSION  1,2,3,0"), "{block}");
        assert!(block.contains("VALUE \"FileVersion\", \"1.2.3-beta.1\""), "{block}");
        assert!(block.contains("VALUE \"ProductVersion\", \"1.2.3-beta.1\""), "{block}");
        assert!(block.contains("VALUE \"OriginalFilename\", \"sample.exe\""), "{block}");
        assert!(!block.contains("LegalCopyright"));
    }

    #[test]
    fn version_block_follows_the_requested_language_and_optional_copyright() {
        let mut resources = resources("2.0.0");
        resources.identity.lang_id = LANG_ZH_CN;
        resources.identity.legal_copyright = "© Sample Ltd.".into();
        let block = version_info_block(&resources).unwrap();
        assert!(block.contains("BLOCK \"080404b0\""), "{block}");
        assert!(block.contains("VALUE \"Translation\", 0x0804, 1200"), "{block}");
        assert!(block.contains("VALUE \"LegalCopyright\", \"© Sample Ltd.\""), "{block}");
    }

    #[test]
    fn identity_values_cannot_break_out_of_the_resource_script() {
        let cases: [(&str, fn(&mut ExeIdentity)); 6] = [
            ("quote", |id| id.product_name = "Say \"hi\"".into()),
            ("newline", |id| id.file_description = "two\nlines".into()),
            ("empty", |id| id.company_name = "  ".into()),
            ("too long", |id| id.internal_name = format!("{}{}", "a".repeat(260), "b")),
            ("path separator", |id| id.internal_name = "../sample".into()),
            ("version text", |_| {}),
        ];
        for (label, mutate) in cases {
            let mut resources = resources("1.0.0");
            if label == "version text" {
                resources.version = PackageVersion { numeric: [1, 0, 0, 0], text: "1.0.0\"".into() };
            } else {
                mutate(&mut resources.identity);
            }
            assert!(version_info_block(&resources).is_err(), "expected `{label}` to be rejected");
        }
    }

    #[test]
    fn script_combines_application_icons_with_one_generated_version_block() {
        let script = "1 ICON \"app.ico\"\n2 ICON \"doc.ico\"";
        let text = render_script(Some(script), &resources("1.0.0")).unwrap();
        assert!(text.starts_with("// Compiled into the executable by crabpad_assets::exe_resources.\n#pragma code_page(65001)\n"), "{text}");
        assert!(text.contains(script), "{text}");
        assert_eq!(text.matches("1 VERSIONINFO").count(), 1, "{text}");
        assert!(text.contains("FILEVERSION     1,0,0,0"), "{text}");
    }

    #[test]
    fn script_without_application_icons_still_carries_the_version() {
        let text = render_script(None, &resources("1.0.0")).unwrap();
        assert_eq!(text.matches("1 VERSIONINFO").count(), 1, "{text}");
    }

    #[test]
    fn script_refuses_a_second_version_source() {
        let hand_written = "// 版本信息块（VERSIONINFO）\n1 VERSIONINFO\nBEGIN\nEND";
        let err = render_script(Some(hand_written), &resources("1.0.0")).unwrap_err();
        assert!(err.contains("must not define VERSIONINFO"), "{err}");
        let commented = "1 ICON \"app.ico\"\n// VERSIONINFO is generated by the SDK";
        assert!(render_script(Some(commented), &resources("1.0.0")).is_ok());
    }

    #[test]
    fn resource_compiler_is_taken_from_path_only_when_present() {
        let dir = scratch("path");
        std::fs::write(dir.join("rc.exe"), b"").unwrap();
        let path = env::join_paths([dir.clone(), PathBuf::from(r"Z:\no\such\dir")]).unwrap();
        assert_eq!(rc_exe_on_path(&path), Some(dir.join("rc.exe")));
        let empty = env::join_paths([PathBuf::from(r"Z:\no\such\dir")]).unwrap();
        assert_eq!(rc_exe_on_path(&empty), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn newest_windows_kits_version_wins_regardless_of_string_order() {
        let bin = scratch("kits");
        for (version, arch) in [
            ("10.0.9.1000", "x64"),
            ("10.0.19041.0", "x64"),
            ("10.0.22621.0", "x64"),
            ("10.0.22621.0", "arm64"),
            ("10.0.26100.1", "arm64"),
        ] {
            let dir = bin.join(version).join(arch);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("rc.exe"), b"").unwrap();
        }
        assert_eq!(rc_exe_in_windows_kits(&bin, "x64"), Some(bin.join("10.0.22621.0").join("x64").join("rc.exe")));
        assert_eq!(
            rc_exe_in_windows_kits(&bin, "arm64"),
            Some(bin.join("10.0.26100.1").join("arm64").join("rc.exe"))
        );
        assert_eq!(rc_exe_in_windows_kits(&bin, "x86"), None);
        assert_eq!(rc_exe_in_windows_kits(&bin.join("missing"), "x64"), None);
        let _ = std::fs::remove_dir_all(&bin);
    }
}
