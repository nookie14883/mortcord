use std::{env, fs, path::PathBuf, process::Command};

#[path = "tools/tray_icons.rs"]
mod tray_icons;

fn resource_compiler() -> PathBuf {
    let path = env::var_os("PATH").unwrap_or_default();
    if let Some(rc) = env::split_paths(&path)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join("rc.exe"))
        .find(|rc| rc.is_file())
    {
        return rc;
    }

    // rc запускается на машине сборки, даже если цель другой архитектуры.
    let arch = match env::consts::ARCH {
        "aarch64" => "arm64",
        "x86" => "x86",
        _ => "x64",
    };
    let sdks = [
        env::var_os("WindowsSdkDir").map(PathBuf::from),
        env::var_os("ProgramFiles(x86)").map(|dir| PathBuf::from(dir).join("Windows Kits/10")),
    ];
    for sdk in sdks.into_iter().flatten() {
        let Ok(bins) = fs::read_dir(sdk.join("bin")) else {
            continue;
        };
        let newest = bins
            .flatten()
            .filter_map(|bin| {
                let version = bin
                    .file_name()
                    .to_str()?
                    .split('.')
                    .map(str::parse::<u32>)
                    .collect::<Result<Vec<_>, _>>()
                    .ok()?;
                let rc = bin.path().join(arch).join("rc.exe");
                rc.is_file().then_some((version, rc))
            })
            .max();
        if let Some((_, rc)) = newest {
            return rc;
        }
    }
    panic!("Для сборки Mortcord под Windows MSVC нужен rc.exe из Windows SDK");
}

fn main() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows")
        || env::var("CARGO_CFG_TARGET_ENV").as_deref() != Ok("msvc")
    {
        return;
    }
    println!("cargo:rerun-if-env-changed=WindowsSdkDir");
    println!("cargo:rerun-if-changed=assets/mortcord.ico");
    println!("cargo:rerun-if-changed=tools/tray_icons.rs");
    println!("cargo:rerun-if-changed=assets/mortcord.manifest");

    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    tray_icons::generate(&out);
    let source = out.join("mortcord.rc");
    let resource = out.join("mortcord.res");
    let version = env!("CARGO_PKG_VERSION");
    let file_version = format!(
        "{},{},{},0",
        env!("CARGO_PKG_VERSION_MAJOR"),
        env!("CARGO_PKG_VERSION_MINOR"),
        env!("CARGO_PKG_VERSION_PATCH")
    );
    let script = format!(
        r#"1 ICON "mortcord.ico"
2 ICON "tray-quiet.ico"
3 ICON "tray-speaking.ico"
4 ICON "tray-muted.ico"
5 ICON "tray-deaf.ico"
1 24 "mortcord.manifest"
1 VERSIONINFO
FILEVERSION {file_version}
PRODUCTVERSION {file_version}
FILEOS 0x40004
FILETYPE 1
BEGIN
    BLOCK "StringFileInfo"
    BEGIN
        BLOCK "040904B0"
        BEGIN
            VALUE "FileDescription", "Mortcord"
            VALUE "FileVersion", "{version}"
            VALUE "OriginalFilename", "Mortcord.exe"
            VALUE "ProductName", "Mortcord"
            VALUE "ProductVersion", "{version}"
        END
    END
    BLOCK "VarFileInfo"
    BEGIN
        VALUE "Translation", 0x0409, 1200
    END
END
"#
    );
    fs::write(&source, script).expect("Не удалось записать mortcord.rc");
    let status = Command::new(resource_compiler())
        .current_dir("assets")
        .args(["/nologo", "/i"])
        .arg(&out)
        .arg("/fo")
        .arg(&resource)
        .arg(&source)
        .status()
        .expect("Не удалось запустить rc.exe");
    assert!(status.success(), "Ошибка компиляции ресурсов Mortcord");
    // RT_MANIFEST с идентификатором 1 уже находится в mortcord.res.
    println!("cargo:rustc-link-arg-bin=mortcord=/MANIFEST:NO");
    println!("cargo:rustc-link-arg-bin=mortcord={}", resource.display());
}
