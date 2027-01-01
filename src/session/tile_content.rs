//! Loading and validation for authored tile content.
use std::fs;

use anyhow::{Context, Result, bail};
use serde_json::Value;

use super::read_md;

pub(super) fn validate_markdown(md: &str, has_database: bool) -> Result<()> {
    let has_live_dynamic = md.split("```").step_by(2).any(|prose| {
        prose
            .split('`')
            .step_by(2)
            .any(|text| text.contains("{{sql:") || text.contains("{{image:"))
    });
    if has_live_dynamic && !has_database {
        bail!("markdown SQL/image expressions require --db <path>");
    }
    Ok(())
}

pub(super) fn validate_mermaid_source(source: &str) -> Result<()> {
    if source.trim().is_empty() {
        bail!("Mermaid source must not be empty");
    }
    Ok(())
}

pub(super) fn read_mermaid_source(value: &str, inline: bool) -> Result<String> {
    let source = if inline || value == "-" {
        read_md(value)?
    } else {
        fs::read_to_string(value).with_context(|| format!("reading Mermaid source {value:?}"))?
    };
    validate_mermaid_source(&source)?;
    Ok(source)
}

pub(super) fn read_ml_architecture_spec(value: &str, inline: bool) -> Result<Value> {
    let source = if inline || value == "-" {
        read_md(value)?
    } else {
        fs::read_to_string(value)
            .with_context(|| format!("reading ML architecture spec {value:?}"))?
    };
    let spec: Value = serde_json::from_str(&source).context("ML architecture spec must be JSON")?;
    let obj = spec
        .as_object()
        .context("ML architecture spec must be an object")?;
    let required_text = |value: &Value, field: &str| -> Result<()> {
        if value
            .get(field)
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
        {
            Ok(())
        } else {
            bail!("ML architecture needs nonempty '{field}'")
        }
    };
    required_text(&spec, "model")?;
    required_text(&spec, "input")?;
    required_text(&spec, "output")?;
    let stack = obj.get("stack").context("ML architecture needs 'stack'")?;
    let repeat = stack.get("repeat").and_then(Value::as_u64).unwrap_or(0);
    if repeat == 0 || repeat > 10000 {
        bail!("ML architecture stack.repeat must be between 1 and 10000");
    }
    let steps = stack
        .get("steps")
        .and_then(Value::as_array)
        .context("ML architecture stack.steps must be an array")?;
    if steps.is_empty() || steps.len() > 12 {
        bail!("ML architecture stack.steps must contain 1 to 12 stages");
    }
    for (i, step) in steps.iter().enumerate() {
        required_text(step, "label").with_context(|| format!("stack.steps[{i}]"))?;
        if let Some(kind) = step.get("kind").and_then(Value::as_str)
            && !matches!(kind, "attention" | "feedforward" | "moe" | "norm" | "other")
        {
            bail!("stack.steps[{i}].kind must be attention, feedforward, moe, norm, or other");
        }
    }
    if let Some(modules) = obj.get("modules") {
        let modules = modules
            .as_array()
            .context("ML architecture modules must be an array")?;
        if modules.len() > 3 {
            bail!("ML architecture supports at most 3 side modules");
        }
        for (i, module) in modules.iter().enumerate() {
            required_text(module, "title").with_context(|| format!("modules[{i}]"))?;
            let stages = module
                .get("stages")
                .and_then(Value::as_array)
                .context("ML architecture module.stages must be an array")?;
            if stages.is_empty()
                || stages.len() > 6
                || stages.iter().any(|s| s.as_str().is_none_or(str::is_empty))
            {
                bail!("ML architecture modules[{i}].stages must contain 1 to 6 nonempty strings");
            }
        }
    }
    Ok(spec)
}
