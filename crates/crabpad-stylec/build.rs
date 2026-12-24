// The style compiler's executable identity. How resources are baked into an `.exe` lives in
// `crabpad_assets::exe_resources`; the version comes from this crate's Cargo package.
use crabpad_assets::exe_resources::{self, ExeIdentity};

fn main() {
    let identity = ExeIdentity {
        internal_name: "crabpad-stylec".into(),
        original_filename: "crabpad-stylec.exe".into(),
        product_name: "CrabPad Native SDK".into(),
        file_description: "CrabPad Native SDK style compiler".into(),
        company_name: "CrabPad".into(),
        legal_copyright: String::new(),
        lang_id: exe_resources::LANG_EN_US,
    };
    if let Err(error) = exe_resources::embed_for_target(None, identity) {
        panic!("cannot bake the executable resources: {error}");
    }
}
