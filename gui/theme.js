// Semantic category definitions shared by every dashboard section.
// Colors are referenced by semantic token first and resolved through the host
// theme when a literal hex is required (canvas shapes, chart series).

const CATEGORY_ORDER = ["ttft", "model", "shell", "tools", "compaction", "overhead"];

const CATEGORY_META = {
    ttft: {
        key: "ttft",
        label: "Waiting for first token",
        short: "TTFT",
        token: "avatar-cyan",
        icon: "clock",
        hint: "From dispatching a step to the model's first streamed token.",
    },
    model: {
        key: "model",
        label: "Model generation",
        short: "Generation",
        token: "accent",
        icon: "active",
        hint: "First token through the final token, including reasoning and tool-argument tokens.",
    },
    shell: {
        key: "shell",
        label: "Shell execution",
        short: "Shell",
        token: "avatar-orange",
        icon: "terminal",
        hint: "Time shell commands hold the turn after the model stops generating.",
    },
    tools: {
        key: "tools",
        label: "Other tools",
        short: "Tools",
        token: "avatar-green",
        icon: "console",
        hint: "File, search, web and MCP tools. Delegated subagent calls are excluded when the child session is part of the view.",
    },
    compaction: {
        key: "compaction",
        label: "Context compaction",
        short: "Compaction",
        token: "avatar-purple",
        icon: "status",
        hint: "Summarising context so the conversation fits the model window.",
    },
    overhead: {
        key: "overhead",
        label: "Other overhead",
        short: "Overhead",
        token: "text-weaker",
        icon: "info",
        hint: "Failed waits, retries, post-stream settlement and unclassified gaps inside active turns.",
    },
};

// Order used when stacking bars from the bottom up.
const STACK_ORDER = ["ttft", "model", "shell", "tools", "compaction", "overhead"];

function meta(key) {
    return CATEGORY_META[key] || CATEGORY_META.overhead;
}

/** Resolve every category color to a literal hex for the active theme. */
function resolveColors(Theme, ui) {
    const out = {};
    for (const key of CATEGORY_ORDER) {
        let hex = null;
        try {
            hex = Theme.Resolve(CATEGORY_META[key].token);
        } catch (err) {
            hex = null;
        }
        out[key] = hex ? ui.hex(hex) : CATEGORY_META[key].token;
    }
    return out;
}

module.exports = { CATEGORY_ORDER, CATEGORY_META, STACK_ORDER, meta, resolveColors };
