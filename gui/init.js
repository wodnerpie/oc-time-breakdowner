// Time Breakdowner — OpenCode Desktop (Rune / Psychoscript) half.
//
// Contributes:
//   - "Time Breakdowner" fullscreen dashboard dialog (command, slash command, titlebar pill)
//   - a session side panel with the same analytics scoped to the open session
//
// All data comes from the bundled server plugin over Server.RpcAsync
// ("oc-time-breakdowner"); this half needs the "server-rpc" capability.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const fmt = require("./format.js");
const theme = require("./theme.js");
const dashboard = require("./dashboard.js");
const { createStore, DIALOG_ID } = require("./store.js");

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Sessions = ctx.GetService("Sessions");
    const Dialog = ctx.GetService("Dialog");
    const Store = ctx.GetService("Store");
    const Theme = ctx.GetService("Theme");
    const Toast = ctx.GetService("Toast");
    const Layout = ctx.GetService("Layout");

    // Host-owned text fields. The n-th editor created here keeps its identity across hot reloads.
    const searchEd = ctx.CreateEditor("");
    const fromEd = ctx.CreateEditor("");
    const toEd = ctx.CreateEditor("");

    let dialogVisible = false;
    let panelProps = null;

    const env = {
        Server,
        Sessions,
        Dialog,
        Store,
        Theme,
        Toast,
        Layout,
        editors: { search: searchEd, from: fromEd, to: toEd },
        // Visibility is tracked here because Dialog.IsOpen() may not report a just-opened dialog
        // synchronously inside the same click handler.
        dialogShowing: () => dialogVisible,
        panelSessionId: () => (panelProps && panelProps.sessionId) || "",
        setCustomEditors: (from, to) => {
            fromEd.SetText(String(from || ""));
            toEd.SetText(String(to || ""));
        },
        resolveColors: () => theme.resolveColors(Theme, ui),
        openDialog,
        closeDialog,
    };

    const store = createStore(env, ctx);

    function openDialog() {
        if (!Dialog.IsOpen(DIALOG_ID)) Dialog.Open(DIALOG_ID);
        dialogVisible = true;
        store.dialogOpened();
    }

    function closeDialog() {
        dialogVisible = false;
        Dialog.Close();
        store.dialogClosed();
    }

    // ---- Search field for the session picker --------------------------------------------------
    searchEd.Changed.Connect((text) => {
        if (store.state.pickerOpen && store.state.pickerKind === "session") store.pickerSearch(text);
    });
    searchEd.Submitted.Connect((text) => {
        if (store.state.pickerOpen && store.state.pickerKind === "session") store.pickerSearch(text);
    });

    // ---- Fullscreen dashboard dialog ------------------------------------------------------------
    ctx.AddDialog({
        id: DIALOG_ID,
        title: "Time Breakdowner",
        size: "fullscreen",
        render: (view, props) => {
            dialogVisible = true;
            // Kick off (or confirm) loading once the frame commits; a no-op when already loaded.
            task.defer(() => store.onDialogRendered());
            return dashboard.render(view, env, store, { kind: "dialog", width: 1240, directory: "", sessionId: "" });
        },
        onDismiss: () => {
            if (dialogVisible) {
                dialogVisible = false;
                store.dialogClosed();
            }
        },
    });

    // ---- Session side panel ---------------------------------------------------------------------
    ctx.AddPanel({
        id: "panel",
        title: "Time Breakdowner",
        description: "Where this session's time goes: TTFT, generation, shell, tools and overhead",
        icon: "clock",
        wide: true,
        width: 640,
        order: 45,
        render: (view, props) => {
            panelProps = props;
            store.notePanel(props);
            const width = props && props.width ? props.width : 640;
            return dashboard.render(view, env, store, {
                kind: "panel",
                width,
                directory: (props && props.directory) || "",
                sessionId: (props && props.sessionId) || "",
            });
        },
        onFocus: (props) => {
            panelProps = props || null;
            store.panelFocus(props || {});
        },
        onClose: () => {
            panelProps = null;
            store.panelClosed();
        },
    });

    // ---- Commands -------------------------------------------------------------------------------
    ctx.AddCommand({
        id: "open",
        title: "Time Breakdowner: Open dashboard",
        description: "Where agent time goes: TTFT, model generation, shell, tools and overhead",
        keywords: "time breakdown ttft generation latency performance analytics dashboard profile tokens speed",
        group: "Time Breakdowner",
        bind: "mod+alt+t",
        slash: { name: "timebreakdowner" },
        run: () => {
            openDialog();
        },
    });

    ctx.AddCommand({
        id: "panel",
        title: "Time Breakdowner: Toggle side panel",
        description: "Show this session's time breakdown beside the conversation",
        keywords: "time breakdown panel sidebar ttft generation analytics",
        group: "Time Breakdowner",
        section: "navigation",
        requiresSession: true,
        run: () => {
            Layout.TogglePanel("panel");
        },
    });

    // ---- Titlebar pill --------------------------------------------------------------------------
    ctx.AddTitlebarItem({
        id: "open",
        alwaysInTitlebar: true,
        show: () => ({ label: "Time", title: "Time Breakdowner — where agent time goes", icon: "clock" }),
        run: () => {
            openDialog();
        },
    });

    // ---- Live refresh hooks ---------------------------------------------------------------------
    // Every milestone that changes live state (step phase, tool/shell start and end, compaction,
    // execution start/stop, session lifecycle) triggers a debounced overview refresh. The store
    // extrapolates open intervals between refreshes so durations and shares tick in real time, and
    // glows the category bar of whatever is running.
    const liveEvents = [
        "session.execution.started",
        "session.execution.succeeded",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.step.started",
        "session.step.first-token",
        "session.step.streamed",
        "session.step.ended",
        "session.step.failed",
        "session.retry.scheduled",
        "session.tool.input.started",
        "session.tool.called",
        "session.tool.success",
        "session.tool.failed",
        "session.shell.started",
        "session.shell.ended",
        "session.compaction.started",
        "session.compaction.ended",
        "session.compaction.failed",
        "session.idle",
        "session.created",
        "session.deleted",
    ];
    for (const type of liveEvents) {
        Server.OnEvent(type).Connect((event) => store.onLiveEvent(event || { type }));
    }

    Server.Connected.Connect((up) => {
        if (up) store.onReconnect();
    });

    Sessions.RoutedChanged.Connect(() => store.onRoutedChanged());

    ctx.Disposing.Connect(() => {
        store.dispose();
    });
});
