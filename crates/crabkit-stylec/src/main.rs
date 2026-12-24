use std::io::Write;
use std::path::Path;

const USAGE: &str = "usage: crabkit-stylec <input.css> <new-output.tbl> | --parse-json <input-dir> <new-output.json> | --compile-ui <ui-src-dir> <new-output.tbl> <new-output.json>";

fn write_exclusive(output: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(output)
        .map_err(|error| format!("{}: {error}", output.display()))?;
    file.write_all(bytes)
        .map_err(|error| format!("{}: {error}", output.display()))
}

fn run() -> Result<(), String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() == 3 && args[0] == "--parse-json" {
        let json = crabkit_stylec::report::parse_directory_json(Path::new(&args[1]))?;
        let output = Path::new(&args[2]);
        write_exclusive(output, json.as_bytes())?;
        println!("stylec: PASS json {}", output.display());
        return Ok(());
    }
    if args.len() == 4 && args[0] == "--compile-ui" {
        let (tbl, json) = crabkit_stylec::report::compile_ui_directory(Path::new(&args[1]), "ui/src")?;
        let tbl_out = Path::new(&args[2]);
        let json_out = Path::new(&args[3]);
        write_exclusive(tbl_out, tbl.as_bytes())?;
        write_exclusive(json_out, json.as_bytes())?;
        println!("stylec: PASS ui rows={} {}", tbl.lines().count(), tbl_out.display());
        return Ok(());
    }
    if args.len() != 2 {
        return Err(USAGE.into());
    }
    let source = std::fs::read_to_string(&args[0]).map_err(|error| format!("{}: {error}", args[0]))?;
    let compiled = crabkit_stylec::compile_named(&source, &args[0])?;
    let output = Path::new(&args[1]);
    write_exclusive(output, compiled.as_bytes())?;
    println!("stylec: PASS rows={} {}", compiled.lines().count(), output.display());
    Ok(())
}

fn main() {
    if let Err(error) = run() {
        eprintln!("stylec: FAIL {error}");
        std::process::exit(1);
    }
}
