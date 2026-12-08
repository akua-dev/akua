//! Convert a chart's `values.schema.json` (JSON Schema) into a
//! typed KCL `schema Values` declaration.
//!
//! Helm charts ship with an optional `values.schema.json` at the
//! chart root, used by `helm install --validate` to reject bad
//! `values.yaml` inputs. When present, we generate a KCL mirror so
//! Package authors get the same shape under their IDE / LSP:
//!
//! ```kcl
//! import charts.nginx as nginx
//!
//! _values = nginx.Values {
//!     replicaCount = 3
//!     image = nginx.ValuesImage { tag = "1.27" }
//! }
//! helm.template(helm.Template { chart = nginx.path, values = _values })
//! ```
//!
//! ## Scope
//!
//! gets the common shapes: objects, primitives,
//! arrays, enums. Deferred:
//!
//! - `$ref` (needs a two-pass resolver)
//! - `allOf` / `oneOf` / `anyOf` (no clean KCL mapping short of
//!   generated union types)
//! - `pattern` / `format` validation (would need KCL `check:` blocks)
//!
//! Unknown shapes collapse to `any` — the author can override field
//! by field if the generated schema isn't tight enough.

use serde::{de::Error as _, Deserialize};
use serde_json::value::RawValue;
use std::collections::{BTreeMap, HashSet};

/// Input JSON Schema — we model only the subset we handle. Other
/// keywords (`pattern`, `format`, `allOf`, …) are silently ignored
/// on a best-effort basis; stricter validation lives upstream in
/// helm's own `--validate`.
#[derive(Debug)]
struct JsonSchema<'a> {
    ty: Option<TypeSpec>,
    properties: Option<Vec<(String, usize)>>,
    additional_properties: Option<bool>,
    pattern_properties: bool,
    required: HashSet<String>,
    items: Option<usize>,
    default: Option<&'a RawValue>,
    /// Trailing docstring; surfaced as KCL field doc.
    description: Option<String>,
}

// A raw object retains the last occurrence of each keyword (like JSON.parse).
// Only decode values the generator consumes: even a valid JSON number may be
// outside the range of serde_json::Value in an ignored constraint.
type RawObject<'a> = BTreeMap<String, &'a RawValue>;

fn keyword<'a, T: Deserialize<'a>>(
    object: &RawObject<'a>,
    key: &str,
) -> serde_json::Result<Option<T>> {
    object
        .get(key)
        .map(|raw| serde_json::from_str(raw.get()))
        .transpose()
}

impl<'a> JsonSchema<'a> {
    // Children refer to slots rather than owning subtrees, so neither parsing
    // nor dropping a deep schema needs a Rust stack frame per node.
    fn parse(root: &'a RawValue) -> serde_json::Result<Vec<Self>> {
        let mut raw_nodes = vec![root];
        let mut nodes = Vec::new();
        while let Some(&raw) = raw_nodes.get(nodes.len()) {
            let object = serde_json::from_str(raw.get())?;
            nodes.push(Self::parse_node(object, &mut raw_nodes)?);
        }
        Ok(nodes)
    }

    fn parse_node(
        object: RawObject<'a>,
        raw_nodes: &mut Vec<&'a RawValue>,
    ) -> serde_json::Result<Self> {
        let mut child_slot = |raw| {
            let slot = raw_nodes.len();
            raw_nodes.push(raw);
            slot
        };
        let properties = keyword::<RawObject>(&object, "properties")?.map(|fields| {
            fields
                .into_iter()
                .map(|(name, raw)| (name, child_slot(raw)))
                .collect()
        });
        let additional_properties = object
            .get("additionalProperties")
            .copied()
            .map(parse_additional_properties)
            .transpose()?;
        Ok(Self {
            ty: keyword(&object, "type")?,
            properties,
            additional_properties,
            pattern_properties: object.contains_key("patternProperties"),
            required: keyword(&object, "required")?.unwrap_or_default(),
            items: object.get("items").copied().map(child_slot),
            default: object.get("default").copied(),
            description: keyword(&object, "description")?,
        })
    }
}

fn parse_additional_properties(raw: &RawValue) -> serde_json::Result<bool> {
    if !raw.get().starts_with('{') {
        return serde_json::from_str(raw.get());
    }

    // These nodes never produce KCL fields. Validate their shape without
    // storing them alongside the emitted fields.
    let mut pending = vec![raw];
    while let Some(raw) = pending.pop() {
        let node: RawObject = serde_json::from_str(raw.get())?;
        keyword::<TypeSpec>(&node, "type")?;
        keyword::<Vec<String>>(&node, "required")?;
        keyword::<String>(&node, "description")?;
        if let Some(fields) = keyword::<RawObject>(&node, "properties")? {
            pending.extend(fields.into_values());
        }
        pending.extend(node.get("items").copied());
        if let Some(&additional) = node.get("additionalProperties") {
            if additional.get().starts_with('{') {
                pending.push(additional);
            } else {
                serde_json::from_str::<bool>(additional.get())?;
            }
        }
    }
    Ok(true)
}

/// `type:` in JSON Schema can be a string or an array (union).
/// The string form maps to one KCL built-in. The array form: a
/// `"null"` member makes the field optional (the `["string","null"]`
/// optionality idiom); the remaining non-null members map to a KCL
/// union annotation (`int | str`) when there's more than one, or a
/// single built-in when there's one.
#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum TypeSpec {
    Single(String),
    Union(Vec<String>),
}

impl TypeSpec {
    fn primary(&self) -> Option<&str> {
        match self {
            TypeSpec::Single(s) => Some(s.as_str()),
            TypeSpec::Union(v) => v.iter().map(String::as_str).find(|t| *t != "null"),
        }
    }

    fn members(&self) -> &[String] {
        match self {
            TypeSpec::Single(s) => std::slice::from_ref(s),
            TypeSpec::Union(v) => v,
        }
    }

    /// True when the union admits `"null"` — JSON Schema's way of
    /// expressing optionality, which KCL models as a non-required field.
    fn is_nullable(&self) -> bool {
        matches!(self, TypeSpec::Union(v) if v.iter().any(|t| t == "null"))
    }
}

/// Generated KCL source. The caller writes it to the chart's
/// per-render module next to `path` / `sha256`.
#[derive(Debug, Clone, Default)]
pub struct GeneratedKcl {
    /// Top-level schema declarations, in dependency order. The root
    /// schema is always named `Values`; nested object schemas are
    /// named `Values<Path>` (e.g. `ValuesImage`, `ValuesImageTag`).
    pub source: String,
    /// The root object was inferred from keywords without an explicit type.
    pub inferred: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum ValuesSchemaError {
    #[error("values.schema.json not valid JSON: {0}")]
    Parse(#[from] serde_json::Error),

    /// A `properties` key is not a legal KCL identifier. Property names
    /// are emitted verbatim into the generated `schema` body, so a key
    /// that isn't `[A-Za-z_][A-Za-z0-9_]*` is rejected rather than
    /// emitted — a crafted key (e.g. containing a newline + statement)
    /// could otherwise inject KCL into the consumer's signed output.
    #[error("values.schema.json property name is not a valid KCL identifier: {name:?}")]
    InvalidPropertyName { name: String },
}

/// Convert `values.schema.json` bytes to a KCL `schema Values` block
/// plus any nested supporting schemas. Root schema is always named
/// `Values`; callers prefix with `<ChartName>Values` themselves if
/// they want a namespaced shape.
///
/// Returns an empty [`GeneratedKcl`] when the input schema is not
/// an object — helm's `values.yaml` is always a dict, so a non-
/// object root schema is a defect in the chart; we surface it as
/// "no typed schema generated" rather than erroring.
pub fn generate_from_bytes(bytes: &[u8]) -> Result<GeneratedKcl, ValuesSchemaError> {
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    let nodes = JsonSchema::parse(serde_json::from_slice(bytes)?)?;
    generate(&nodes)
}

fn generate(nodes: &[JsonSchema]) -> Result<GeneratedKcl, ValuesSchemaError> {
    let root = &nodes[0];
    let is_object = match &root.ty {
        Some(ty) => ty.primary() == Some("object"),
        None => {
            root.properties.is_some()
                || root.additional_properties.is_some()
                || root.pattern_properties
        }
    };
    if !is_object {
        return Ok(GeneratedKcl::default());
    }
    let inferred = root.ty.is_none();
    let mut declarations = Vec::new();
    let mut pending = vec![ObjectDeclaration::new(root, "Values".to_owned(), inferred)];
    while let Some(parent) = pending.last_mut() {
        if let Some((name, slot)) = parent.fields.next() {
            if let Some((child, name)) = parent.emit_field(nodes, name, *slot)? {
                pending.push(ObjectDeclaration::new(&nodes[child], name, inferred));
            }
        } else {
            parent.body.push('\n');
            declarations.push(std::mem::take(&mut parent.body));
            pending.pop();
        }
    }
    Ok(GeneratedKcl {
        source: declarations.join("\n"),
        inferred,
    })
}

// Suspend a parent at its next field while emitting the child's declaration.
struct ObjectDeclaration<'a> {
    name: String,
    body: String,
    fields: std::slice::Iter<'a, (String, usize)>,
    required: &'a HashSet<String>,
}

impl<'a> ObjectDeclaration<'a> {
    fn new(schema: &'a JsonSchema, name: String, inferred: bool) -> Self {
        let mut body = format!("schema {name}:\n");
        if let Some(doc) = schema.description.as_deref() {
            body.push_str(&format_docstring(doc, 4));
            body.push('\n');
        }

        let fields = schema.properties.as_deref().unwrap_or_default();
        let empty = fields.is_empty();
        // Explicitly typed charts are default-open. In an inferred Values
        // tree, named fields catch typos unless the chart opts into a map.
        let open = schema
            .additional_properties
            .unwrap_or(!inferred || empty || schema.pattern_properties);
        if open {
            body.push_str("    [str]: any\n");
        } else if empty {
            body.push_str("    check:\n        True\n");
        }
        Self {
            name,
            body,
            fields: fields.iter(),
            required: &schema.required,
        }
    }

    fn emit_field(
        &mut self,
        nodes: &[JsonSchema],
        prop_name: &str,
        slot: usize,
    ) -> Result<Option<(usize, String)>, ValuesSchemaError> {
        // Property names are emitted verbatim into the schema body. A
        // key that isn't a legal KCL identifier (one with a newline,
        // `:`, etc.) could inject statements into the consumer's signed
        // output, so reject it rather than emit it raw. The downstream
        // KCL parser is not a defense here — valid-but-injected KCL
        // parses fine.
        if !is_kcl_identifier(prop_name) {
            return Err(ValuesSchemaError::InvalidPropertyName {
                name: prop_name.to_string(),
            });
        }

        let prop_schema = &nodes[slot];
        let is_required = self.required.contains(prop_name);
        let nested_name = format!("{}{}", self.name, pascal_case(prop_name));
        let (ty, child) = render_type(nodes, slot, nested_name);

        // A nullable type (`["...","null"]`) means the field may be
        // absent; KCL models that as an optional field regardless of
        // whether JSON Schema marked it required or gave it a default.
        let nullable = prop_schema
            .ty
            .as_ref()
            .map(TypeSpec::is_nullable)
            .unwrap_or(false);

        let default = default_literal(prop_schema)?;
        let opt_marker = if nullable || !(is_required || default.is_some()) {
            "?"
        } else {
            ""
        };
        let assignment = default.map(|d| format!(" = {d}")).unwrap_or_default();

        self.body
            .push_str(&format!("    {prop_name}{opt_marker}: {ty}{assignment}\n"));

        if let Some(desc) = prop_schema.description.as_deref() {
            self.body.push_str(&format_docstring(desc, 4));
            self.body.push('\n');
        }
        Ok(child)
    }
}

/// Peel array layers and return the supporting object declaration, if any.
fn render_type(
    nodes: &[JsonSchema],
    mut slot: usize,
    mut name: String,
) -> (String, Option<(usize, String)>) {
    let mut arrays = 0;
    let (inner, child) = loop {
        let schema = &nodes[slot];
        // Multi-member unions (more than one non-null type) map to a
        // KCL union annotation `T1 | T2`. A single-member union (the
        // common `["string","null"]` optionality idiom) drops through
        // to the primary fast path below — optionality is handled by
        // the field's `?` marker, not the type.
        if let Some(TypeSpec::Union(members)) = schema.ty.as_ref() {
            let non_null: Vec<&str> = members
                .iter()
                .map(String::as_str)
                .filter(|t| *t != "null")
                .collect();
            if non_null.len() > 1 {
                // object/array members can't be named per-member here
                // (we'd need a synthesized schema per branch); fall back
                // to `any` for the whole field rather than guess.
                if non_null.iter().any(|t| *t == "object" || *t == "array") {
                    break ("any".to_string(), None);
                }
                let parts: Vec<&str> = non_null.into_iter().map(primitive_kcl_type).collect();
                break (parts.join(" | "), None);
            }
        }
        let primary = schema.ty.as_ref().and_then(TypeSpec::primary).unwrap_or("");
        match primary {
            "object" => break (name.clone(), Some((slot, name))),
            "array" => {
                arrays += 1;
                let Some(item) = schema.items else {
                    break ("any".to_string(), None);
                };
                name.push_str("Item");
                slot = item;
            }
            other => break (primitive_kcl_type(other).to_string(), None),
        }
    };
    (
        format!("{}{inner}{}", "[".repeat(arrays), "]".repeat(arrays)),
        child,
    )
}

/// Map a JSON Schema primitive name to its KCL built-in. Unknown or
/// unmappable types (`null`, anything we don't model) collapse to `any`.
fn primitive_kcl_type(json_type: &str) -> &'static str {
    match json_type {
        "string" => "str",
        "integer" => "int",
        "number" => "float",
        "boolean" => "bool",
        _ => "any",
    }
}

/// Render a JSON default value as a KCL literal. Returns `None`
/// for shapes we can't render (arbitrary nested dicts, etc.) —
/// the caller falls back to an unpopulated optional field.
fn default_literal(schema: &JsonSchema) -> serde_json::Result<Option<String>> {
    let Some(raw) = schema.default else {
        return Ok(None);
    };
    let Some(ty) = &schema.ty else {
        return default_for_type(raw.get(), "any");
    };
    for member in ty.members() {
        if let Some(literal) = default_for_type(raw.get(), member)? {
            return Ok(Some(literal));
        }
    }
    Ok(None)
}

fn default_for_type(raw: &str, json_type: &str) -> serde_json::Result<Option<String>> {
    // RawValue has already validated the JSON syntax. Check the token kind
    // before decoding: defaults ignored for this type can contain huge numbers.
    let first = raw.as_bytes()[0];
    match json_type {
        "null" | "array" | "object" => return Ok(None),
        "boolean" if !matches!(first, b't' | b'f') => return Ok(None),
        "string" if first != b'"' => return Ok(None),
        "integer" | "number" if !matches!(first, b'-' | b'0'..=b'9') => return Ok(None),
        "integer" => {
            if let Some(value) = exact_integer(raw) {
                return Ok(Some(value.to_string()));
            }
            // Outside the native integer range retain the host's toFixed policy.
            let Ok(f) = serde_json::from_str::<f64>(raw) else {
                return Ok(None); // A valid number outside the finite f64 range.
            };
            return Ok(
                (f.fract() == 0.0).then(|| ryu_js::Buffer::new().format_to_fixed(f, 0).to_owned())
            );
        }
        "number" => return number_literal(raw, false).map(Some),
        _ => {}
    }
    json_value_to_kcl(raw).map(Some)
}

/// Normalize a JSON decimal as coefficient * 10^scale. Removing trailing
/// zeroes first also handles coefficients too long to parse before scaling.
fn exact_integer(raw: &str) -> Option<i128> {
    let (mantissa, exponent) = raw.split_once(['e', 'E']).unwrap_or((raw, "0"));
    let unsigned = mantissa.trim_start_matches('-');
    let (whole, fraction) = unsigned.split_once('.').unwrap_or((unsigned, ""));
    let digits = format!("{whole}{fraction}");
    let coefficient = digits.trim_end_matches('0');
    if coefficient.is_empty() {
        return Some(0);
    }
    let scale = exponent
        .parse::<i64>()
        .ok()?
        .checked_sub(fraction.len() as i64)?
        .checked_add((digits.len() - coefficient.len()) as i64)?;
    let magnitude = coefficient
        .parse::<u64>()
        .ok()?
        .checked_mul(10u64.checked_pow(scale.try_into().ok()?)?)?;
    let value = i128::from(magnitude);
    Some(if mantissa.starts_with('-') {
        -value
    } else {
        value
    })
}

fn number_literal(raw: &str, preserve_rounded_integer: bool) -> serde_json::Result<String> {
    // Rust and JS both parse a valid decimal outside the f64 range as signed infinity.
    let value = raw.parse::<f64>().map_err(serde_json::Error::custom)?;
    if preserve_rounded_integer {
        if let Some(integer) = exact_integer(raw).filter(|&integer| integer != value as i128) {
            return Ok(integer.to_string());
        }
    }
    Ok(ryu_js::Buffer::new().format(value).to_owned())
}

fn json_value_to_kcl(raw: &str) -> serde_json::Result<String> {
    enum Part<'a> {
        Value(&'a str),
        Key(String),
        Punctuation(&'static str),
    }

    let mut out = String::new();
    let mut pending = vec![Part::Value(raw)];
    while let Some(part) = pending.pop() {
        match part {
            Part::Punctuation(text) => out.push_str(text),
            Part::Key(key) => {
                out.push_str(&kcl_string_literal(&key));
                out.push_str(": ");
            }
            Part::Value(raw) => match raw.as_bytes()[0] {
                b'n' => out.push_str("None"),
                b't' => out.push_str("True"),
                b'f' => out.push_str("False"),
                b'"' => out.push_str(&kcl_string_literal(&serde_json::from_str::<String>(raw)?)),
                b'[' => {
                    out.push('[');
                    pending.push(Part::Punctuation("]"));
                    let items: Vec<&RawValue> = serde_json::from_str(raw)?;
                    for (i, item) in items.into_iter().enumerate().rev() {
                        pending.push(Part::Value(item.get()));
                        if i != 0 {
                            pending.push(Part::Punctuation(", "));
                        }
                    }
                }
                b'{' => {
                    out.push('{');
                    pending.push(Part::Punctuation("}"));
                    let fields: RawObject = serde_json::from_str(raw)?;
                    // Object.entries in the CLI sorted keys by UTF-16 code units.
                    let mut fields: Vec<_> = fields.into_iter().collect();
                    fields.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
                    for (i, (key, value)) in fields.into_iter().enumerate().rev() {
                        pending.push(Part::Value(value.get()));
                        pending.push(Part::Key(key));
                        if i != 0 {
                            pending.push(Part::Punctuation(", "));
                        }
                    }
                }
                _ => out.push_str(&number_literal(raw, true)?),
            },
        }
    }
    Ok(out)
}

/// Format as a KCL string literal — quote + escape `\` and `"`.
/// Pub for reuse by `stdlib::build_chart_module`, which also emits
/// string literals (chart paths) and needs the same escaping rules.
pub(crate) fn kcl_string_literal(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            _ => out.push(c),
        }
    }
    out.push('"');
    out
}

/// True when `s` is a legal KCL identifier (`[A-Za-z_][A-Za-z0-9_]*`).
/// Property names are emitted verbatim into a `schema` body, so only
/// identifier-shaped keys are safe to emit; anything else could carry
/// a statement-injecting payload (newline, `:`, `=`, …) into the
/// consumer's signed render output.
fn is_kcl_identifier(s: &str) -> bool {
    let mut chars = s.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Indent a docstring block at `indent` spaces. KCL docstrings use
/// triple-quoted strings on the line below the field.
///
/// The description text comes from the chart's `values.schema.json` and
/// is untrusted: an embedded `"""` would close the docstring early and
/// let trailing text become schema/module body. We neutralize every
/// run of quotes that could form (or extend) a `"""` delimiter by
/// inserting a backslash, which KCL reads as an escaped quote inside
/// the string rather than a delimiter. This keeps the prose readable
/// while making breakout impossible.
fn format_docstring(text: &str, indent: usize) -> String {
    let pad = " ".repeat(indent);
    // ECMAScript trim includes the BOM and excludes NEXT LINE.
    let trimmed = neutralize_triple_quotes(
        text.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{0085}')),
    );
    // Single-line doc → single-line docstring, multi-line → block.
    if !trimmed.contains('\n') {
        format!("{pad}\"\"\"{trimmed}\"\"\"")
    } else {
        let body = trimmed
            .split('\n')
            .map(|l| format!("{pad}{l}"))
            .collect::<Vec<_>>()
            .join("\n");
        format!("{pad}\"\"\"\n{body}\n{pad}\"\"\"")
    }
}

/// Escape every `"` in a run of two or more consecutive quotes so the
/// text can never form a `"""` docstring delimiter, and escape a quote
/// adjacent to either end (a leading/trailing quote would merge with
/// the wrapping delimiter into `""""`). A lone interior quote is left
/// as-is — KCL permits a single `"` inside a triple-quoted string.
fn neutralize_triple_quotes(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    for (i, &c) in chars.iter().enumerate() {
        if c == '"' {
            let prev_quote = i > 0 && chars[i - 1] == '"';
            let next_quote = i + 1 < chars.len() && chars[i + 1] == '"';
            let at_edge = i == 0 || i + 1 == chars.len();
            // Escape if this quote is part of a >=2 quote run, or sits
            // against the delimiter we're about to wrap it in.
            if prev_quote || next_quote || at_edge {
                out.push('\\');
            }
        }
        out.push(c);
    }
    out
}

/// `replicaCount` / `image_pull_policy` → `ReplicaCount` / `ImagePullPolicy`.
/// Used to name nested schemas off property names. Non-ident chars
/// (dots, slashes from JSON-Pointer-ish keys) are dropped so the
/// result is always a valid KCL identifier. A leading digit or empty
/// result gets `_` prefixed so the identifier parses; no silent empty
/// schema names.
fn pascal_case(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut capitalize_next = true;
    for c in s.chars() {
        if c.is_ascii_alphanumeric() {
            if capitalize_next {
                out.extend(c.to_uppercase());
                capitalize_next = false;
            } else {
                out.push(c);
            }
        } else {
            // `_`, `-`, `.`, `/`, etc. — treat all as word separators.
            capitalize_next = true;
        }
    }
    // KCL identifiers can't start with a digit and can't be empty.
    match out.chars().next() {
        None => "_".to_string(),
        Some(c) if c.is_ascii_digit() => format!("_{out}"),
        _ => out,
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deep_named_fields_emit_children_before_parents_and_preserve_port() {
        let depth = 64;
        let schema = format!(
            r#"{{"type":"object","properties":{{"port":{{"type":"integer","default":7}},"x":{}{{"type":"string"}}{}}}}}"#,
            r#"{"type":"object","properties":{"x":"#.repeat(depth - 1),
            "}}".repeat(depth - 1),
        );
        let mut expected = String::new();
        for level in (1..depth).rev() {
            let name = format!("Values{}", "X".repeat(level));
            let ty = if level == depth - 1 {
                "str".to_owned()
            } else {
                format!("{name}X")
            };
            expected.push_str(&format!(
                "schema {name}:\n    [str]: any\n    x?: {ty}\n\n\n"
            ));
        }
        expected.push_str("schema Values:\n    [str]: any\n    port: int = 7\n    x?: ValuesX\n\n");
        assert_eq!(
            generate_from_bytes(schema.as_bytes()).unwrap().source,
            expected
        );
    }

    #[test]
    fn deep_untyped_array_default_preserves_literal_and_port() {
        let literal = format!("{}7{}", "[".repeat(128), "]".repeat(128));
        let schema = format!(
            r#"{{"type":"object","properties":{{"options":{{"default":{literal}}},"port":{{"type":"integer","default":7}}}}}}"#
        );
        assert_eq!(
            generate_from_bytes(schema.as_bytes()).unwrap().source,
            format!("schema Values:\n    [str]: any\n    options: any = {literal}\n    port: int = 7\n\n")
        );
    }

    #[test]
    fn untyped_default_preserves_rounded_integers_in_all_three_spellings() {
        let schema = br#"{"type":"object","additionalProperties":false,"properties":{
            "options":{"default":{"a":9007199254740993,"b":9007199254740993.0,"c":9007199254740993e0}}
        }}"#;
        assert_eq!(
            generate_from_bytes(schema).unwrap().source,
            "schema Values:\n    options: any = {\"a\": 9007199254740993, \"b\": 9007199254740993, \"c\": 9007199254740993}\n\n"
        );
    }

    #[test]
    fn untyped_default_uses_js_spelling_for_exactly_representable_numbers() {
        let schema = br#"{"type":"object","additionalProperties":false,"properties":{
            "options":{"default":{"id":1000000000000000128,"decimal":1000000000000000128.0}}
        }}"#;
        assert_eq!(
            generate_from_bytes(schema).unwrap().source,
            concat!(
                "schema Values:\n",
                "    options: any = {\"decimal\": 1000000000000000100, \"id\": 1000000000000000100}\n\n"
            )
        );
    }

    #[test]
    fn number_default_overflow_preserves_signed_literals_and_other_fields() {
        let schema = br#"{"type":"object","additionalProperties":false,"properties":{
            "limit":{"type":"number","default":1e400},
            "port":{"type":"integer","default":7},
            "minimum":{"type":"number","default":-1e400}
        }}"#;
        assert_eq!(
            generate_from_bytes(schema).unwrap().source,
            "schema Values:\n    limit: float = Infinity\n    minimum: float = -Infinity\n    port: int = 7\n\n"
        );
    }

    #[test]
    fn untyped_default_overflow_preserves_nested_signed_literals() {
        let schema = br#"{"type":"object","additionalProperties":false,"properties":{
            "options":{"default":{"limits":[-1e400,1e400]}},
            "port":{"type":"integer","default":7}
        }}"#;
        assert_eq!(
            generate_from_bytes(schema).unwrap().source,
            "schema Values:\n    options: any = {\"limits\": [-Infinity, Infinity]}\n    port: int = 7\n\n"
        );
    }

    #[test]
    fn overflowing_integer_default_leaves_other_defaults_intact() {
        let schema = br#"{"type":"object","properties":{
            "limit":{"type":"integer","default":1e400},
            "port":{"type":"integer","default":7}
        }}"#;
        let source = generate_from_bytes(schema).unwrap().source;
        assert!(source.contains("    limit?: int\n"), "{source}");
        assert!(source.contains("    port: int = 7\n"), "{source}");
    }

    #[test]
    fn number_defaults_use_the_same_js_spelling() {
        let generate = |token: &str| {
            let schema = format!(
                r#"{{"type":"object","properties":{{"limit":{{"type":"number","default":{token}}}}}}}"#
            );
            generate_from_bytes(schema.as_bytes()).unwrap().source
        };
        let integer = generate("1000000000000000128");
        assert_eq!(integer, generate("1000000000000000128.0"));
        assert!(
            integer.contains("    limit: float = 1000000000000000100\n"),
            "{integer}"
        );
    }

    #[test]
    fn unused_defaults_do_not_hide_chart_fields() {
        let schema = br#"{"type":"object","default":{"limit":1e400},"properties":{
            "port":{"type":"integer","default":7},
            "labels":{"type":"object","default":{"limit":1e400}}
        }}"#;
        let source = generate_from_bytes(schema).unwrap().source;
        assert!(source.contains("    port: int = 7\n"), "{source}");
        assert!(source.contains("    labels?: ValuesLabels\n"), "{source}");
    }

    #[test]
    fn integer_defaults_use_the_exact_decimal_value() {
        let schema = br#"{"type":"object","properties":{
            "decimal":{"type":"integer","default":9007199254740993.0},
            "scaled":{"type":"integer","default":-9007199254740993000e-3},
            "shifted":{"type":"integer","default":0.009007199254740993e18}
        }}"#;
        let source = generate_from_bytes(schema).unwrap().source;
        assert!(
            source.contains("    decimal: int = 9007199254740993\n"),
            "{source}"
        );
        assert!(
            source.contains("    scaled: int = -9007199254740993\n"),
            "{source}"
        );
        assert!(
            source.contains("    shifted: int = 9007199254740993\n"),
            "{source}"
        );
    }

    #[test]
    fn chart_source_preserves_host_bytes_and_integer_defaults() {
        let schema = br#"{"type":"object","properties":{
            "labels":{"type":"object"},
            "empty":{"type":"object","additionalProperties":false},
            "account":{"type":"integer","default":9007199254740993},
            "ratio":{"type":"number","default":1.0},
            "fraction":{"type":"number","default":1000000000000000.25},
            "untyped":{"default":null}
        }}"#;
        assert_eq!(
            generate_from_bytes(schema).unwrap().source,
            concat!(
                "schema ValuesEmpty:\n    check:\n        True\n\n\n",
                "schema ValuesLabels:\n    [str]: any\n\n\n",
                "schema Values:\n    [str]: any\n    account: int = 9007199254740993\n",
                "    empty?: ValuesEmpty\n    fraction: float = 1000000000000000.2\n",
                "    labels?: ValuesLabels\n    ratio: float = 1\n    untyped: any = None\n\n"
            )
        );
    }

    #[test]
    fn properties_without_root_type_generate_values() {
        let out =
            generate_from_bytes(br#"{"properties":{"replicas":{"type":"integer"}}}"#).unwrap();
        assert_eq!(out.source, "schema Values:\n    replicas?: int\n\n");
    }

    #[test]
    fn empty_object_keywords_still_identify_an_object_root() {
        for (input, body) in [
            (r#"{"properties":{}}"#, "    [str]: any"),
            (r#"{"patternProperties":{}}"#, "    [str]: any"),
            (
                r#"{"additionalProperties":false}"#,
                "    check:\n        True",
            ),
        ] {
            let out = generate_from_bytes(input.as_bytes()).unwrap();
            assert_eq!(out.source, format!("schema Values:\n{body}\n\n"));
        }
        assert!(generate_from_bytes(b"{}").unwrap().source.is_empty());
    }

    #[test]
    fn non_object_root_produces_empty_output() {
        let input = br#"{ "type": "string", "properties": {"x": {"type": "string"}} }"#;
        let out = generate_from_bytes(input).unwrap();
        assert_eq!(out.source, "");
    }

    #[test]
    fn primitive_fields_render() {
        let input = br#"{
            "type": "object",
            "properties": {
                "replicaCount": { "type": "integer", "default": 1 },
                "name":         { "type": "string",  "default": "hello" },
                "debug":        { "type": "boolean", "default": false },
                "ratio":        { "type": "number",  "default": 0.5 }
            }
        }"#;
        let out = generate_from_bytes(input).unwrap();
        assert!(
            out.source.contains("replicaCount: int = 1"),
            "{}",
            out.source
        );
        assert!(
            out.source.contains("name: str = \"hello\""),
            "{}",
            out.source
        );
        assert!(out.source.contains("debug: bool = False"), "{}", out.source);
        assert!(out.source.contains("ratio: float = 0.5"), "{}", out.source);
        assert!(out.source.starts_with("schema Values:"));
        assert_eq!(
            out.source,
            "schema Values:\n    [str]: any\n    debug: bool = False\n    name: str = \"hello\"\n    ratio: float = 0.5\n    replicaCount: int = 1\n\n"
        );
    }

    #[test]
    fn required_fields_have_no_question_mark() {
        let input = br#"{
            "type": "object",
            "properties": {
                "host":    { "type": "string" },
                "replicas":{ "type": "integer", "default": 2 }
            },
            "required": ["host"]
        }"#;
        let out = generate_from_bytes(input).unwrap();
        assert!(out.source.contains("host: str"), "{}", out.source);
        // Required fields don't get the `?`; neither do fields with
        // a default (they resolve without input).
        assert!(!out.source.contains("host?:"), "{}", out.source);
        assert!(!out.source.contains("replicas?:"), "{}", out.source);
    }

    #[test]
    fn optional_without_default_has_question_mark() {
        let input = br#"{
            "type": "object",
            "properties": {
                "note": { "type": "string" }
            }
        }"#;
        let out = generate_from_bytes(input).unwrap();
        assert!(out.source.contains("note?: str"), "{}", out.source);
    }

    #[test]
    fn descriptions_generate_parseable_kcl_docstrings() {
        let input = br#"{
            "type": "object",
            "description": "Chart values.",
            "properties": {
                "host": {
                    "type": "string",
                    "description": "Public hostname."
                }
            },
            "required": ["host"]
        }"#;

        let out = generate_from_bytes(input).unwrap();
        let issues = crate::package_k::lint_kcl_source("values.k", &out.source).unwrap();

        assert!(
            issues.is_empty(),
            "source:\n{}\nissues: {:?}",
            out.source,
            issues
        );
    }

    #[test]
    fn nested_object_generates_support_schema() {
        let input = br#"{
            "type": "object",
            "properties": {
                "image": {
                    "type": "object",
                    "properties": {
                        "repository": { "type": "string" },
                        "tag":        { "type": "string", "default": "latest" }
                    },
                    "required": ["repository"]
                }
            }
        }"#;
        let out = generate_from_bytes(input).unwrap();
        assert!(out.source.contains("image?: ValuesImage"), "{}", out.source);
        assert!(out.source.contains("schema ValuesImage:"), "{}", out.source);
        assert!(out.source.contains("repository: str"), "{}", out.source);
        // `tag` is optional in JSON Schema but carries a default, so
        // the KCL field resolves without input — no `?` needed.
        assert!(
            out.source.contains("tag: str = \"latest\""),
            "{}",
            out.source
        );
    }

    #[test]
    fn arrays_render_with_item_type() {
        let input = br#"{
            "type": "object",
            "properties": {
                "hosts": {
                    "type": "array",
                    "items": { "type": "string" }
                }
            }
        }"#;
        let out = generate_from_bytes(input).unwrap();
        assert!(out.source.contains("hosts?: [str]"), "{}", out.source);
    }

    #[test]
    fn array_without_items_is_any() {
        let input = br#"{
            "type": "object",
            "properties": {
                "stuff": { "type": "array" }
            }
        }"#;
        let out = generate_from_bytes(input).unwrap();
        assert!(out.source.contains("stuff?: [any]"), "{}", out.source);
    }

    #[test]
    fn nullable_single_member_union_stays_optional() {
        // `["string", "null"]` has one non-null member: it renders as
        // a plain `str` (no `|`), forced optional by the `"null"`.
        let input = br#"{
            "type": "object",
            "properties": {
                "maybe": { "type": ["string", "null"] }
            }
        }"#;
        let out = generate_from_bytes(input).unwrap();
        assert!(out.source.contains("maybe?: str"), "{}", out.source);
    }

    #[test]
    fn multi_member_nullable_union_emits_union_annotation() {
        // A union like `["string","integer","null"]` with a default
        // whose JSON type is only ONE of the members must emit a real
        // KCL union annotation (`int | str`), not collapse to the first
        // member with a contradictory default. Collapsing produced e.g.
        // `port: str = 8080` which aborts the evaluator at type-pack.
        let input = br#"{
            "type": "object",
            "properties": {
                "port": { "type": ["string", "integer", "null"], "default": 8080 }
            }
        }"#;
        let out = generate_from_bytes(input).unwrap();
        // Annotation is a union containing int and str, field optional
        // because the union is nullable.
        assert!(
            out.source.contains("port?: int | str = 8080")
                || out.source.contains("port?: str | int = 8080"),
            "expected union annotation, got:\n{}",
            out.source
        );
        // Must NOT emit the contradictory bare-`str`-with-int-default.
        assert!(
            !out.source.contains("port?: str = 8080") && !out.source.contains("port: str = 8080"),
            "emitted contradictory bare annotation:\n{}",
            out.source
        );
    }

    #[test]
    fn contradictory_defaults_are_not_emitted() {
        // Chart schemas in the wild can declare defaults that do not
        // match their own type. Emitting `field: str = None` hands KCL
        // a schema/default contradiction and can abort the evaluator at
        // type-pack time during render.
        let input = br#"{
            "type": "object",
            "properties": {
                "nullableByDefault": { "type": "string", "default": null },
                "nullableUnion": { "type": ["string", "null"], "default": null },
                "wrongPrimitive": { "type": "string", "default": 80 },
                "wrongArrayItem": {
                    "type": "array",
                    "items": { "type": "string" },
                    "default": [80]
                },
                "floatInteger": { "type": "integer", "default": 1.0 }
            }
        }"#;
        let out = generate_from_bytes(input).unwrap();
        assert!(
            out.source.contains("nullableByDefault?: str"),
            "{}",
            out.source
        );
        assert!(out.source.contains("nullableUnion?: str"), "{}", out.source);
        assert!(
            out.source.contains("wrongPrimitive?: str"),
            "{}",
            out.source
        );
        assert!(
            out.source.contains("wrongArrayItem?: [str]"),
            "{}",
            out.source
        );
        assert!(
            out.source.contains("floatInteger: int = 1"),
            "{}",
            out.source
        );
        assert!(
            !out.source.contains("nullableByDefault: str = None")
                && !out.source.contains("nullableByDefault?: str = None"),
            "emitted contradictory null default:\n{}",
            out.source
        );
        assert!(
            !out.source.contains("nullableUnion?: str = None"),
            "emitted nullable-union null default:\n{}",
            out.source
        );
        assert!(
            !out.source.contains("wrongPrimitive: str = 80")
                && !out.source.contains("wrongPrimitive?: str = 80"),
            "emitted contradictory primitive default:\n{}",
            out.source
        );
        assert!(
            !out.source.contains("wrongArrayItem?: [str] = [80]"),
            "emitted shallow-validated array default:\n{}",
            out.source
        );
    }

    #[test]
    fn non_nullable_union_is_required_union() {
        // `["string","integer"]` (no null) → `str | int`. Because the
        // union is not nullable, the field's `?` is governed by the
        // normal required/default rules — here it's `required`, so no `?`.
        let input = br#"{
            "type": "object",
            "properties": {
                "value": { "type": ["string", "integer"] }
            },
            "required": ["value"]
        }"#;
        let out = generate_from_bytes(input).unwrap();
        assert!(
            out.source.contains("value: str | int"),
            "expected required union, got:\n{}",
            out.source
        );
        assert!(
            !out.source.contains("value?:"),
            "non-nullable union must not be optional:\n{}",
            out.source
        );
    }

    #[test]
    fn pascal_case_handles_snake_and_kebab() {
        assert_eq!(pascal_case("replicaCount"), "ReplicaCount");
        assert_eq!(pascal_case("image_pull_policy"), "ImagePullPolicy");
        assert_eq!(pascal_case("node-selector"), "NodeSelector");
    }

    #[test]
    fn pascal_case_guards_kcl_identifier_shape() {
        // Leading digit → prefixed `_` so the result is a legal KCL
        // identifier. Without the guard the generated `schema 2xx:`
        // would fail to parse.
        assert_eq!(pascal_case("2xx"), "_2xx");
        // Non-ident chars (dots from JSON-Pointer-ish keys) become
        // word boundaries, not identifier content.
        assert_eq!(pascal_case("foo.bar"), "FooBar");
        assert_eq!(pascal_case("api/v1"), "ApiV1");
        // Empty input → sentinel rather than an empty identifier.
        assert_eq!(pascal_case(""), "_");
    }

    #[test]
    fn kcl_string_literal_escapes() {
        assert_eq!(kcl_string_literal("plain"), r#""plain""#);
        assert_eq!(kcl_string_literal(r#"a"b"#), r#""a\"b""#);
        assert_eq!(kcl_string_literal(r"a\b"), r#""a\\b""#);
    }

    #[test]
    fn empty_object_schema_accepts_arbitrary_keys() {
        let input = br#"{ "type": "object", "properties": {} }"#;
        let out = generate_from_bytes(input).unwrap();
        assert_eq!(out.source, "schema Values:\n    [str]: any\n\n");
    }

    #[test]
    fn deep_additional_properties_keep_values_open_and_preserve_port() {
        let schema = [
            r#"{"type":"object","properties":{"port":{"type":"integer","default":7}},"additionalProperties":"#,
            &r#"{"type":"object","properties":{"x":"#.repeat(64),
            r#"{"type":"string"}"#,
            &"}}".repeat(64),
            "}",
        ]
        .concat();
        assert_eq!(
            generate_from_bytes(schema.as_bytes()).unwrap().source,
            "schema Values:\n    [str]: any\n    port: int = 7\n\n"
        );
    }

    #[test]
    fn malformed_json_surfaces_parse_error() {
        let input = b"not json {{{";
        let err = generate_from_bytes(input).unwrap_err();
        assert!(matches!(err, ValuesSchemaError::Parse(_)));
    }

    #[test]
    fn malformed_schema_nodes_do_not_generate_values() {
        for source in [
            r#"["object"]"#,
            r#"{"type":"object","properties":{"x":["integer"]}}"#,
            r#"{"type":"object","additionalProperties":null}"#,
            r#"{"additionalProperties":{"properties":{"x":{"items":{"additionalProperties":{"required":[7]}}}}}}"#,
        ] {
            assert!(generate_from_bytes(source.as_bytes()).is_err());
        }
    }

    #[test]
    fn injected_property_name_is_rejected_not_emitted() {
        // A property key crafted to break out of the field line and
        // inject a top-level statement into `schema Values`. The key
        // contains a `:` + newline + a fabricated assignment.
        let input = br#"{
            "type": "object",
            "properties": {
                "x: int\n    INJECTED = 999\n    y": { "type": "string" }
            }
        }"#;
        let result = generate_from_bytes(input);
        // Either the generator refuses the whole schema (structured
        // error) or it never emits the injected statement. We require
        // the injected token to be absent from any generated source.
        match result {
            Err(ValuesSchemaError::InvalidPropertyName { .. }) => {}
            Ok(gen) => assert!(
                !gen.source.contains("INJECTED"),
                "injected statement leaked into generated source:\n{}",
                gen.source
            ),
            Err(other) => panic!("unexpected error: {other:?}"),
        }
    }

    #[test]
    fn description_triple_quote_cannot_escape_docstring() {
        // A description that closes the docstring early and appends a
        // fabricated top-level statement.
        let input = br#"{
            "type": "object",
            "description": "ok \"\"\"\n_INJECTED = 1\nschema Evil:\n    z: int\n\"\"\"",
            "properties": {
                "host": { "type": "string" }
            },
            "required": ["host"]
        }"#;
        let out = generate_from_bytes(input).unwrap();
        // The raw `"""` must not survive: any embedded triple-quote is
        // neutralized (escaped) so it cannot close the docstring and let
        // trailing text become module body. No unescaped `"""` should
        // appear inside the description payload.
        assert!(
            !out.source.contains("ok \"\"\""),
            "unescaped triple-quote survived in description:\n{}",
            out.source
        );
        // The injected statement must NOT appear as a top-level (column
        // 0) statement — it stays indented inside the docstring block.
        assert!(
            !out.source.lines().any(|l| l.starts_with("_INJECTED")),
            "injected statement reached module body:\n{}",
            out.source
        );
        assert!(
            !out.source.lines().any(|l| l.starts_with("schema Evil")),
            "injected schema reached module body:\n{}",
            out.source
        );
        // And the generated module must still be valid, parseable KCL —
        // a successful breakout would instead produce a parse error.
        let issues = crate::package_k::lint_kcl_source("values.k", &out.source).unwrap();
        assert!(
            issues.is_empty(),
            "source:\n{}\nissues: {:?}",
            out.source,
            issues
        );
    }

    #[test]
    fn is_kcl_identifier_matches_grammar() {
        assert!(is_kcl_identifier("replicaCount"));
        assert!(is_kcl_identifier("image_pull_policy"));
        assert!(is_kcl_identifier("_private"));
        assert!(is_kcl_identifier("a1"));
        assert!(!is_kcl_identifier(""));
        assert!(!is_kcl_identifier("1abc"));
        assert!(!is_kcl_identifier("node-selector"));
        assert!(!is_kcl_identifier("foo.bar"));
        assert!(!is_kcl_identifier("x: int\n    INJECTED = 1"));
    }
}
