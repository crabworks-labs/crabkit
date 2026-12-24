//! JSON parse report for multi-file CSS component baking (used by extract-naive.mjs).
//! Zero external crate dependencies: emits strict RFC 8259 JSON directly.

use std::fmt::Write;
use std::path::Path;

use crate::css::{self, Compound, Decl, Rule};
use crate::{conditional_rows, keyframe_rows, media, table};

fn push_escaped(out: &mut String, value: &str) {
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\x08' => out.push_str("\\b"),
            '\x0c' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn push_str_array(out: &mut String, items: &[String]) {
    out.push('[');
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        push_escaped(out, item);
    }
    out.push(']');
}

fn push_decls(out: &mut String, decls: &[Decl]) {
    out.push('[');
    for (i, decl) in decls.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"prop\":");
        push_escaped(out, &decl.prop);
        out.push_str(",\"value\":");
        push_escaped(out, &decl.value);
        out.push_str(",\"important\":");
        out.push_str(if decl.important { "true" } else { "false" });
        out.push('}');
    }
    out.push(']');
}

fn push_chain(out: &mut String, chain: &[Compound]) {
    out.push('[');
    for (i, seg) in chain.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"combinator\":");
        push_escaped(out, &seg.combinator);
        out.push_str(",\"tag\":");
        push_escaped(out, &seg.tag);
        out.push_str(",\"id\":");
        push_escaped(out, &seg.id);
        out.push_str(",\"classes\":");
        push_str_array(out, &seg.classes);
        out.push_str(",\"attrs\":");
        push_str_array(out, &seg.attrs);
        out.push_str(",\"pseudos\":");
        push_str_array(out, &seg.pseudos);
        out.push_str(",\"pseudoElements\":");
        push_str_array(out, &seg.pseudo_elements);
        out.push('}');
    }
    out.push(']');
}

fn encode_rule_table(rule: &Rule) -> Result<Option<String>, String> {
    let table = table::rule_row(rule).map(|row| format!("{row}\n"));
    table.map(|t| conditional_rows(&rule.media, &t)).transpose()
}

pub fn parse_directory_json(dir: &Path) -> Result<String, String> {
    let mut entries = std::fs::read_dir(dir)
        .map_err(|e| format!("{}: {e}", dir.display()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("{}: {e}", dir.display()))?;
    entries.sort_by_key(|entry| entry.file_name());

    let mut sources = Vec::new();
    let mut rules_out = Vec::new();
    let mut ats_out = Vec::new();

    for entry in entries {
        let path = entry.path();
        let meta = std::fs::symlink_metadata(&path).map_err(|e| format!("{}: {e}", path.display()))?;
        if !meta.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !name.ends_with(".css") {
            continue;
        }
        let content = std::fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
        let parsed = css::parse_css(&content);
        sources.push(name.to_string());
        for rule in parsed.rules {
            let tbl = encode_rule_table(&rule)?;
            rules_out.push((name.to_string(), rule, tbl));
        }
        for at in parsed.at_rules {
            let tbl = if at.name == "@keyframes" {
                let count = ats_out
                    .iter()
                    .filter(|(_, _, t): &&(String, _, Option<String>)| t.is_some())
                    .count();
                if count >= 128 {
                    return Err("CSS exceeds the 128 keyframe definition limit".into());
                }
                let rows = keyframe_rows(&at)?;
                Some(conditional_rows(&at.media, &rows)?)
            } else if at.name == "@media" {
                let condition = if at.media.is_empty() {
                    at.prelude.clone()
                } else {
                    format!("{} && {}", at.media, at.prelude)
                };
                media::encode(&condition)?;
                None
            } else {
                None
            };
            ats_out.push((name.to_string(), at, tbl));
        }
    }

    let mut out = String::with_capacity(64 * 1024);
    out.push_str("{\"sources\":");
    push_str_array(&mut out, &sources);
    out.push_str(",\"rules\":[");
    for (i, (src, rule, tbl)) in rules_out.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"selector\":");
        push_escaped(&mut out, &rule.selector);
        out.push_str(",\"chain\":");
        push_chain(&mut out, &rule.chain);
        out.push_str(",\"media\":");
        push_escaped(&mut out, &rule.media);
        out.push_str(",\"decls\":");
        push_decls(&mut out, &rule.decls);
        out.push_str(",\"src\":");
        push_escaped(&mut out, src);
        out.push_str(",\"table\":");
        match tbl {
            Some(t) => push_escaped(&mut out, t),
            None => out.push_str("null"),
        }
        out.push('}');
    }
    out.push_str("],\"atRules\":[");
    for (i, (src, at, tbl)) in ats_out.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"name\":");
        push_escaped(&mut out, &at.name);
        out.push_str(",\"prelude\":");
        push_escaped(&mut out, &at.prelude);
        out.push_str(",\"media\":");
        push_escaped(&mut out, &at.media);
        out.push_str(",\"src\":");
        push_escaped(&mut out, src);
        out.push_str(",\"keyframes\":[");
        for (ki, stop) in at.keyframes.iter().enumerate() {
            if ki > 0 {
                out.push(',');
            }
            out.push_str("{\"progress\":");
            let _ = write!(&mut out, "{}", stop.progress);
            out.push_str(",\"decls\":");
            push_decls(&mut out, &stop.decls);
            out.push('}');
        }
        out.push(']');
        if let Some(t) = tbl {
            out.push_str(",\"table\":");
            push_escaped(&mut out, t);
        }
        out.push('}');
    }
    out.push_str("]}\n");
    Ok(out)
}

fn walk_ui_files(dir: &Path, out: &mut Vec<std::path::PathBuf>) -> Result<(), String> {
    for entry in std::fs::read_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))? {
        let entry = entry.map_err(|e| format!("{}: {e}", dir.display()))?;
        let path = entry.path();
        let meta = std::fs::symlink_metadata(&path).map_err(|e| format!("{}: {e}", path.display()))?;
        if meta.file_type().is_symlink() {
            return Err(format!("symlink not allowed in UI source tree: {}", path.display()));
        }
        if meta.is_dir() {
            walk_ui_files(&path, out)?;
        } else if meta.is_file() {
            out.push(path);
        }
    }
    Ok(())
}

fn extract_style_blocks(src: &str) -> Vec<String> {
    let mut blocks = Vec::new();
    let lower = src.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut pos = 0;
    while pos + 6 <= bytes.len() {
        let Some(rel) = lower[pos..].find("<style") else { break };
        let open = pos + rel;
        let after_name = open + 6;
        let boundary_ok = bytes
            .get(after_name)
            .is_some_and(|b| matches!(b, b'>' | b' ' | b'\t' | b'\r' | b'\n' | b'/'));
        if !boundary_ok {
            pos = after_name;
            continue;
        }
        let Some(gt_rel) = lower[after_name..].find('>') else { break };
        let content_start = after_name + gt_rel + 1;
        if bytes.get(content_start.saturating_sub(2)) == Some(&b'/') {
            pos = content_start;
            continue;
        }
        let Some(end_rel) = lower[content_start..].find("</style>") else { break };
        let content_end = content_start + end_rel;
        blocks.push(src[content_start..content_end].to_string());
        pos = content_end + 8;
    }
    blocks
}

pub fn compile_ui_directory(ui_src: &Path, rel_prefix: &str) -> Result<(String, String), String> {
    if !ui_src.is_dir() {
        return Err(format!("UI source directory not found: {}", ui_src.display()));
    }
    let mut files = Vec::new();
    walk_ui_files(ui_src, &mut files)?;

    let prefix = rel_prefix.trim_matches('/');
    let mut sources: Vec<(String, String)> = Vec::new();
    let styles_css = ui_src.join("styles.css");
    if styles_css.is_file() {
        let content = std::fs::read_to_string(&styles_css)
            .map_err(|e| format!("{}: {e}", styles_css.display()))?;
        let label = if prefix.is_empty() {
            "styles.css".to_string()
        } else {
            format!("{prefix}/styles.css")
        };
        sources.push((label, content));
    }

    for file in files.iter().filter(|f| f.extension().is_some_and(|e| e == "vue")) {
        let text = std::fs::read_to_string(file).map_err(|e| format!("{}: {e}", file.display()))?;
        let rel = file
            .strip_prefix(ui_src)
            .unwrap_or(file)
            .to_string_lossy()
            .replace('\\', "/");
        let base = if prefix.is_empty() {
            rel
        } else {
            format!("{prefix}/{rel}")
        };
        for (idx, block) in extract_style_blocks(&text).into_iter().enumerate() {
            sources.push((format!("{base}#style{idx}"), block));
        }
    }

    let mut source_names = Vec::with_capacity(sources.len());
    let mut rules_out = Vec::new();
    let mut ats_out = Vec::new();

    for (src_name, css_src) in &sources {
        source_names.push(src_name.clone());
        let parsed = css::parse_css(css_src);
        for rule in parsed.rules {
            let tbl = encode_rule_table(&rule)?;
            rules_out.push((src_name.clone(), rule, tbl));
        }
        for at in parsed.at_rules {
            let tbl = if at.name == "@keyframes" {
                let count = ats_out
                    .iter()
                    .filter(|(_, _, t): &&(String, _, Option<String>)| t.is_some())
                    .count();
                if count >= 128 {
                    return Err("CSS exceeds the 128 keyframe definition limit".into());
                }
                let rows = keyframe_rows(&at)?;
                Some(conditional_rows(&at.media, &rows)?)
            } else if at.name == "@media" {
                let condition = if at.media.is_empty() {
                    at.prelude.clone()
                } else {
                    format!("{} && {}", at.media, at.prelude)
                };
                media::encode(&condition)?;
                None
            } else {
                None
            };
            ats_out.push((src_name.clone(), at, tbl));
        }
    }

    let mut tbl_lines = vec![
        "# author.tbl — generated by crabkit-stylec --compile-ui (do not edit by hand)".to_string(),
        format!("# sources: {}", source_names.join(", ")),
        "# row: specificity \\t chain \\t prop \\t value \\t ...".to_string(),
        "# chain segment: comb,tag,id,classes,pseudos,pseudoElements,attrs (comb: \"\"|d|c|a|s); separated by |".to_string(),
        "# values may hold var(--x) / calc() / clamp(): resolve :root theme variables before evaluation".to_string(),
    ];
    for (_, _, tbl) in &ats_out {
        if let Some(t) = tbl {
            tbl_lines.push(t.trim_end().to_string());
        }
    }
    for (_, _, tbl) in &rules_out {
        if let Some(t) = tbl {
            tbl_lines.push(t.trim_end().to_string());
        }
    }
    let tbl_text = format!("{}\n", tbl_lines.join("\n"));

    let mut json_out = String::with_capacity(64 * 1024);
    json_out.push_str("{\"sources\":");
    push_str_array(&mut json_out, &source_names);
    json_out.push_str(",\"rules\":[");
    for (i, (src, rule, tbl)) in rules_out.iter().enumerate() {
        if i > 0 {
            json_out.push(',');
        }
        json_out.push_str("{\"selector\":");
        push_escaped(&mut json_out, &rule.selector);
        json_out.push_str(",\"chain\":");
        push_chain(&mut json_out, &rule.chain);
        json_out.push_str(",\"media\":");
        push_escaped(&mut json_out, &rule.media);
        json_out.push_str(",\"decls\":");
        push_decls(&mut json_out, &rule.decls);
        json_out.push_str(",\"src\":");
        push_escaped(&mut json_out, src);
        json_out.push_str(",\"table\":");
        match tbl {
            Some(t) => push_escaped(&mut json_out, t),
            None => json_out.push_str("null"),
        }
        json_out.push('}');
    }
    json_out.push_str("],\"atRules\":[");
    for (i, (src, at, tbl)) in ats_out.iter().enumerate() {
        if i > 0 {
            json_out.push(',');
        }
        json_out.push_str("{\"name\":");
        push_escaped(&mut json_out, &at.name);
        json_out.push_str(",\"prelude\":");
        push_escaped(&mut json_out, &at.prelude);
        json_out.push_str(",\"media\":");
        push_escaped(&mut json_out, &at.media);
        json_out.push_str(",\"src\":");
        push_escaped(&mut json_out, src);
        json_out.push_str(",\"keyframes\":[");
        for (ki, stop) in at.keyframes.iter().enumerate() {
            if ki > 0 {
                json_out.push(',');
            }
            json_out.push_str("{\"progress\":");
            let _ = write!(&mut json_out, "{}", stop.progress);
            json_out.push_str(",\"decls\":");
            push_decls(&mut json_out, &stop.decls);
            json_out.push('}');
        }
        json_out.push(']');
        if let Some(t) = tbl {
            json_out.push_str(",\"table\":");
            push_escaped(&mut json_out, t);
        }
        json_out.push('}');
    }
    json_out.push_str("]}\n");

    Ok((tbl_text, json_out))
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};
    use super::parse_directory_json;

    fn test_tmp_dir(name: &str) -> PathBuf {
        let base = std::env::var_os("CRABKIT_TEST_TMP")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
                let root = manifest
                    .ancestors()
                    .find(|p| p.join("Cargo.lock").is_file())
                    .unwrap_or(manifest);
                root.join("target").join("tmp")
            });
        base.join(format!("{name}-{}", std::process::id()))
    }

    #[test]
    fn parse_directory_json_encodes_rules_media_and_keyframes() {
        let dir = test_tmp_dir("stylec-report-test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("00-btn.css"),
            "@keyframes fade { from { opacity: 0 } to { opacity: 1 } }\n@media (prefers-color-scheme: dark) { .btn { color: #fff; background: red !important } }\n",
        ).unwrap();
        let json = parse_directory_json(&dir).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(json.contains("\"sources\":[\"00-btn.css\"]"), "{json}");
        assert!(json.contains("\"@media\\tdark\\n1000\\t,,,btn,,,\\tcolor\\t#fff\\t!background\\tred\\n@endmedia\\n\""), "{json}");
        assert!(json.contains("\"@keyframes\\tfade\\n@fade\\t0\\topacity\\t0\\n@fade\\t10000\\topacity\\t1\\n\""), "{json}");
        assert!(json.contains("\"important\":true"), "{json}");
    }

    #[test]
    fn compile_ui_directory_combines_styles_css_and_sfc_style_blocks() {
        let dir = test_tmp_dir("stylec-ui-dir-test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("components")).unwrap();
        std::fs::write(dir.join("styles.css"), ":root { --accent: #007aff; }\n.shell { color: var(--accent); }\n").unwrap();
        std::fs::write(
            dir.join("components/Button.vue"),
            "<template><button class=\"btn\"/></template>\n<style scoped>\n.btn { height: 28px; }\n</style>\n",
        ).unwrap();
        let (tbl, json) = super::compile_ui_directory(&dir, "ui/src").unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(tbl.contains(",,,,:root,,\t--accent\t#007aff"), "{tbl}");
        assert!(tbl.contains(",,,btn,,,\theight\t28px"), "{tbl}");
        assert!(json.contains("\"ui/src/styles.css\""), "{json}");
        assert!(json.contains("\"ui/src/components/Button.vue#style0\""), "{json}");
    }
}
