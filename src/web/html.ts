export type RenderDashboardHtmlOptions = {
  projectId: string;
  initialEpic?: string | null;
  intervalMs?: number;
  csrfToken?: string;
  cspNonce?: string;
};

/** Render self-contained multi-menu local web dashboard HTML with safe human approvals. */
export function renderDashboardHtml(options: RenderDashboardHtmlOptions): string {
  const bootstrap = JSON.stringify({
    projectId: options.projectId,
    initialEpic: options.initialEpic ?? null,
    intervalMs: options.intervalMs ?? 2000,
    csrfToken: options.csrfToken ?? "",
  }).replace(/</g, "\\u003c");
  const scriptTag = options.cspNonce
    ? `<script nonce="${options.cspNonce.replace(/[^A-Za-z0-9+/=_-]/g, "")}">`
    : "<script>";

  return `<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <title>Catenext Dashboard</title>
  <style>
    :root {
      color-scheme: light dark;

      --bg-light: #f4f6fa;
      --panel-light: #ffffff;
      --panel-2-light: #eaeff6;
      --border-light: #7f8ea3;
      --border-subtle-light: #cbd5e1;
      --text-light: #0f172a;
      --muted-light: #475569;
      --accent-light: #1d4ed8;
      --accent-text-light: #ffffff;
      --ok-light: #047857;
      --ok-bg-light: #ecfdf5;
      --warn-light: #b45309;
      --warn-bg-light: #fffbeb;
      --danger-light: #b91c1c;
      --danger-bg-light: #fef2f2;
      --review-light: #6d28d9;
      --review-bg-light: #f5f3ff;
      --info-light: #0369a1;
      --info-bg-light: #f0f9ff;
      --neutral-light: #475569;
      --neutral-bg-light: #f1f5f9;

      --bg-dark: #0b111c;
      --panel-dark: #131b2b;
      --panel-2-dark: #1b263b;
      --border-dark: #5c6f8d;
      --border-subtle-dark: #2c3b55;
      --text-dark: #f1f5f9;
      --muted-dark: #a8b7cc;
      --accent-dark: #93c5fd;
      --accent-text-dark: #0b111c;
      --ok-dark: #6ee7b7;
      --ok-bg-dark: #064e3b;
      --warn-dark: #fcd34d;
      --warn-bg-dark: #451a03;
      --danger-dark: #fca5a5;
      --danger-bg-dark: #450a0a;
      --review-dark: #d8b4fe;
      --review-bg-dark: #2e1065;
      --info-dark: #7dd3fc;
      --info-bg-dark: #0c4a6e;
      --neutral-dark: #cbd5e1;
      --neutral-bg-dark: #1e293b;

      --bg: var(--bg-light);
      --panel: var(--panel-light);
      --panel-2: var(--panel-2-light);
      --border: var(--border-light);
      --border-subtle: var(--border-subtle-light);
      --text: var(--text-light);
      --muted: var(--muted-light);
      --accent: var(--accent-light);
      --accent-text: var(--accent-text-light);
      --ok: var(--ok-light);
      --ok-bg: var(--ok-bg-light);
      --warn: var(--warn-light);
      --warn-bg: var(--warn-bg-light);
      --danger: var(--danger-light);
      --danger-bg: var(--danger-bg-light);
      --review: var(--review-light);
      --review-bg: var(--review-bg-light);
      --info: var(--info-light);
      --info-bg: var(--info-bg-light);
      --neutral: var(--neutral-light);
      --neutral-bg: var(--neutral-bg-light);
    }

    @media (prefers-color-scheme: dark) {
      :root {
        --bg: var(--bg-dark);
        --panel: var(--panel-dark);
        --panel-2: var(--panel-2-dark);
        --border: var(--border-dark);
        --border-subtle: var(--border-subtle-dark);
        --text: var(--text-dark);
        --muted: var(--muted-dark);
        --accent: var(--accent-dark);
        --accent-text: var(--accent-text-dark);
        --ok: var(--ok-dark);
        --ok-bg: var(--ok-bg-dark);
        --warn: var(--warn-dark);
        --warn-bg: var(--warn-bg-dark);
        --danger: var(--danger-dark);
        --danger-bg: var(--danger-bg-dark);
        --review: var(--review-dark);
        --review-bg: var(--review-bg-dark);
        --info: var(--info-dark);
        --info-bg: var(--info-bg-dark);
        --neutral: var(--neutral-dark);
        --neutral-bg: var(--neutral-bg-dark);
      }
    }

    @supports (color: light-dark(white, black)) {
      :root {
        --bg: light-dark(var(--bg-light), var(--bg-dark));
        --panel: light-dark(var(--panel-light), var(--panel-dark));
        --panel-2: light-dark(var(--panel-2-light), var(--panel-2-dark));
        --border: light-dark(var(--border-light), var(--border-dark));
        --border-subtle: light-dark(var(--border-subtle-light), var(--border-subtle-dark));
        --text: light-dark(var(--text-light), var(--text-dark));
        --muted: light-dark(var(--muted-light), var(--muted-dark));
        --accent: light-dark(var(--accent-light), var(--accent-dark));
        --accent-text: light-dark(var(--accent-text-light), var(--accent-text-dark));
        --ok: light-dark(var(--ok-light), var(--ok-dark));
        --ok-bg: light-dark(var(--ok-bg-light), var(--ok-bg-dark));
        --warn: light-dark(var(--warn-light), var(--warn-dark));
        --warn-bg: light-dark(var(--warn-bg-light), var(--warn-bg-dark));
        --danger: light-dark(var(--danger-light), var(--danger-dark));
        --danger-bg: light-dark(var(--danger-bg-light), var(--danger-bg-dark));
        --review: light-dark(var(--review-light), var(--review-dark));
        --review-bg: light-dark(var(--review-bg-light), var(--review-bg-dark));
        --info: light-dark(var(--info-light), var(--info-dark));
        --info-bg: light-dark(var(--info-bg-light), var(--info-bg-dark));
        --neutral: light-dark(var(--neutral-light), var(--neutral-dark));
        --neutral-bg: light-dark(var(--neutral-bg-light), var(--neutral-bg-dark));
      }
    }

    html { accent-color: var(--accent); }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
      font-size: 14px;
    }

    :focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }

    .skip-link {
      position: absolute;
      left: -9999px;
      top: 8px;
      z-index: 100;
      padding: 8px 14px;
      border-radius: 8px;
      background: var(--accent);
      color: var(--accent-text);
      font-weight: 700;
      text-decoration: none;
    }
    .skip-link:focus-visible { left: 12px; }

    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
    .hidden { display: none !important; }
    .muted { color: var(--muted); font-size: 12px; }

    header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 20px;
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      position: sticky;
      top: 0;
      z-index: 20;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }

    .brand h1 {
      margin: 0;
      font-size: 18px;
      font-weight: 700;
      letter-spacing: 0.01em;
    }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      border: 1px solid var(--border);
      background: var(--panel-2);
      color: var(--text);
    }

    .pill.live { color: var(--ok); background: var(--ok-bg); border-color: var(--ok); }
    .pill.paused { color: var(--warn); background: var(--warn-bg); border-color: var(--warn); }

    .controls {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }

    select, input[type="search"], textarea, button {
      font-family: inherit;
      font-size: 13px;
      color: var(--text);
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 6px 10px;
    }

    input[type="search"] { min-width: 180px; }

    button {
      cursor: pointer;
      font-weight: 600;
      background: var(--panel-2);
      transition: border-color 0.12s ease, background-color 0.12s ease;
    }
    button:hover:not(:disabled) { border-color: var(--accent); }
    button:disabled { opacity: 0.6; cursor: not-allowed; }
    button.btn-primary { background: var(--accent); color: var(--accent-text); border-color: var(--accent); }
    button.btn-approve { background: var(--ok-bg); color: var(--ok); border-color: var(--ok); }
    button.btn-revise { background: var(--warn-bg); color: var(--warn); border-color: var(--warn); }

    .toggle-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 10px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--panel);
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }

    .app-shell {
      display: grid;
      grid-template-columns: 232px minmax(0, 1fr);
      gap: 18px;
      max-width: 1780px;
      margin: 0 auto;
      padding: 16px 20px 40px;
      align-items: start;
    }

    .side-nav {
      position: sticky;
      top: 72px;
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 10px;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .nav-btn {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 9px 11px;
      border-radius: 8px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--text);
      text-align: left;
      font-weight: 600;
      font-size: 13px;
    }

    .nav-btn:hover { background: var(--panel-2); border-color: var(--border-subtle); }
    .nav-btn[aria-current="page"] {
      background: var(--info-bg);
      color: var(--info);
      border-color: var(--info);
    }

    .nav-label {
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }

    @media (max-width: 960px) {
      .app-shell {
        grid-template-columns: minmax(0, 1fr);
      }
      .side-nav {
        position: static;
        flex-direction: row;
        overflow-x: auto;
        white-space: nowrap;
        padding: 8px;
      }
      .nav-btn {
        width: auto;
        flex: 0 0 auto;
      }
    }

    main {
      display: flex;
      flex-direction: column;
      gap: 16px;
      min-width: 0;
    }

    .panel-box {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px;
    }

    .section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 12px;
    }

    .section-head h2 { margin: 0; font-size: 16px; font-weight: 700; }
    .section-head h3 { margin: 0; font-size: 14px; font-weight: 700; }

    .feedback-banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 14px;
      border-radius: 10px;
      border: 1px solid var(--border);
      font-size: 13px;
      font-weight: 600;
    }
    .feedback-banner.ok { background: var(--ok-bg); color: var(--ok); border-color: var(--ok); }
    .feedback-banner.warn { background: var(--warn-bg); color: var(--warn); border-color: var(--warn); }
    .feedback-banner.error { background: var(--danger-bg); color: var(--danger); border-color: var(--danger); }

    .approvals-note {
      padding: 9px 12px;
      border-radius: 8px;
      background: var(--info-bg);
      border: 1px solid var(--info);
      color: var(--info);
      font-size: 12px;
      margin-bottom: 12px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }

    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(145px, 1fr));
      gap: 10px;
    }

    .kpi-card {
      background: var(--panel-2);
      border: 1px solid var(--border-subtle);
      border-radius: 10px;
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .kpi-value { font-size: 22px; font-weight: 800; line-height: 1.2; }
    .kpi-label { font-size: 12px; color: var(--muted); font-weight: 600; }

    .grid-2 {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
      gap: 14px;
    }

    .cards-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
      gap: 10px;
    }

    .item-card {
      background: var(--panel-2);
      border: 1px solid var(--border-subtle);
      border-radius: 10px;
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .item-title { font-size: 14px; font-weight: 700; margin: 0; }

    .progress-track {
      width: 100%;
      height: 8px;
      border-radius: 999px;
      background: var(--bg);
      border: 1px solid var(--border-subtle);
      overflow: hidden;
    }
    .progress-fill {
      height: 100%;
      background: var(--ok);
    }

    .approval-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: 4px;
    }

    .stats-bar { display: flex; flex-wrap: wrap; gap: 8px; }
    .stat-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 10px;
      border-radius: 8px;
      border: 1px solid var(--border-subtle);
      background: var(--panel-2);
      font-size: 12px;
      font-weight: 600;
    }

    .board {
      display: flex;
      gap: 12px;
      align-items: flex-start;
      overflow-x: auto;
      padding-bottom: 10px;
    }

    .col {
      flex: 0 0 260px;
      min-width: 240px;
      background: var(--panel-2);
      border: 1px solid var(--border-subtle);
      border-radius: 12px;
      padding: 10px;
      min-height: 170px;
      max-height: calc(100vh - 220px);
      display: flex;
      flex-direction: column;
    }

    .col-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-shrink: 0;
      font-size: 12px;
      font-weight: 700;
      padding-bottom: 8px;
      margin-bottom: 8px;
      border-bottom: 1px solid var(--border-subtle);
    }

    .col-cards {
      overflow-y: auto;
      flex: 1 1 auto;
      min-height: 0;
      padding-right: 2px;
    }

    .card-btn {
      width: 100%;
      text-align: left;
      background: var(--panel);
      border: 1px solid var(--border-subtle);
      border-radius: 8px;
      padding: 10px;
      margin-bottom: 8px;
      display: block;
      font-weight: 400;
    }
    .card-btn:hover { border-color: var(--accent); }
    .card-btn.selected { border-color: var(--accent); background: var(--info-bg); }
    .card-title { font-size: 13px; font-weight: 700; margin-bottom: 6px; color: var(--text); }

    .meta {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      color: var(--muted);
    }

    .badge {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 7px;
      border-radius: 6px;
      font-size: 11px;
      font-weight: 700;
      border: 1px solid var(--border-subtle);
      background: var(--neutral-bg);
      color: var(--neutral);
    }

    .badge.status-DRAFT { color: var(--neutral); background: var(--neutral-bg); border-color: var(--neutral); }
    .badge.status-TODO { color: var(--info); background: var(--info-bg); border-color: var(--info); }
    .badge.status-IN_PROGRESS { color: var(--warn); background: var(--warn-bg); border-color: var(--warn); }
    .badge.status-NEEDS_REVIEW { color: var(--review); background: var(--review-bg); border-color: var(--review); }
    .badge.status-BLOCKED { color: var(--danger); background: var(--danger-bg); border-color: var(--danger); }
    .badge.status-DONE { color: var(--ok); background: var(--ok-bg); border-color: var(--ok); }
    .badge.status-CANCELLED { color: var(--neutral); background: var(--neutral-bg); border-color: var(--neutral); }
    .badge.ready { color: var(--ok); background: var(--ok-bg); border-color: var(--ok); }
    .badge.stale { color: var(--warn); background: var(--warn-bg); border-color: var(--warn); }
    .badge.blocked { color: var(--danger); background: var(--danger-bg); border-color: var(--danger); }

    .doc-split {
      display: grid;
      grid-template-columns: 340px minmax(0, 1fr);
      gap: 14px;
      align-items: start;
    }
    @media (max-width: 960px) {
      .doc-split { grid-template-columns: minmax(0, 1fr); }
    }

    .doc-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
      max-height: 640px;
      overflow-y: auto;
    }

    .doc-reader {
      background: var(--panel-2);
      border: 1px solid var(--border-subtle);
      border-radius: 10px;
      padding: 16px;
      min-height: 360px;
    }

    .md-body h3, .md-body h4 { margin: 14px 0 6px; }
    .md-body p { margin: 8px 0; }
    .md-body ul, .md-body ol { margin: 8px 0; padding-left: 20px; }
    .md-body blockquote {
      margin: 8px 0;
      padding: 6px 12px;
      border-left: 3px solid var(--accent);
      background: var(--panel);
      color: var(--muted);
    }
    .md-body code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      background: var(--panel);
      padding: 1px 5px;
      border-radius: 4px;
      font-size: 12px;
    }

    .subtabs {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      margin-bottom: 12px;
    }

    .subtab-btn[aria-pressed="true"] {
      background: var(--info-bg);
      color: var(--info);
      border-color: var(--info);
    }

    .kv-list {
      display: flex;
      flex-direction: column;
      gap: 4px;
      font-size: 12px;
      color: var(--muted);
    }

    pre {
      margin: 0;
      padding: 10px;
      background: var(--bg);
      border: 1px solid var(--border-subtle);
      border-radius: 8px;
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 12px;
      color: var(--text);
    }

    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td {
      text-align: left;
      padding: 8px;
      border-bottom: 1px solid var(--border-subtle);
      vertical-align: top;
    }
    th { color: var(--muted); font-weight: 700; }
    tr.clickable { cursor: pointer; }
    tr.clickable:hover { background: var(--panel-2); }

    dialog:modal {
      overscroll-behavior: contain;
      margin: auto;
      width: min(740px, calc(100vw - 24px));
      max-height: calc(100dvh - 32px);
      padding: 0;
      border: 1px solid var(--border);
      border-radius: 12px;
      background: var(--panel);
      color: var(--text);
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.35);
    }

    dialog::backdrop {
      overflow: hidden;
      overscroll-behavior: contain;
      background: rgba(8, 13, 24, 0.65);
    }

    .dialog-shell { display: flex; flex-direction: column; max-height: calc(100dvh - 34px); }
    .dialog-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      padding: 14px 18px;
      border-bottom: 1px solid var(--border-subtle);
    }
    .dialog-head h2 { margin: 4px 0 0; font-size: 16px; font-weight: 700; }
    .dialog-body { padding: 14px 18px 18px; overflow-y: auto; display: flex; flex-direction: column; gap: 12px; }
    .detail-section h3 {
      margin: 0 0 6px;
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
    }

    .form-field { display: flex; flex-direction: column; gap: 6px; }
    .form-field label { font-weight: 700; font-size: 13px; }
    .form-field textarea, .form-field input[type="text"], .form-field input[type="number"], .form-field select { width: 100%; }
    .form-field textarea { resize: vertical; }
    .form-error { color: var(--danger); font-size: 12px; font-weight: 600; min-height: 18px; }
    .dialog-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 6px; }

    .settings-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 14px;
    }
    .settings-checks {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    .field-hint {
      font-size: 12px;
      color: var(--muted);
      line-height: 1.45;
    }
    .advanced-details {
      border: 1px solid var(--border-subtle);
      border-radius: 10px;
      background: var(--panel-2);
      overflow: hidden;
    }
    .advanced-summary {
      list-style: none;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      padding: 12px 14px;
      font-weight: 700;
      font-size: 14px;
      user-select: none;
    }
    .advanced-summary::-webkit-details-marker { display: none; }
    .advanced-summary::before {
      content: "▸";
      display: inline-block;
      margin-right: 6px;
      transition: transform 0.12s ease;
    }
    .advanced-details[open] > .advanced-summary::before {
      transform: rotate(90deg);
    }
    .advanced-body {
      padding: 0 14px 14px;
      display: flex;
      flex-direction: column;
      gap: 14px;
      border-top: 1px solid var(--border-subtle);
      padding-top: 14px;
    }
    .tool-picker-toolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .tool-picker-toolbar input[type="search"] {
      flex: 1 1 220px;
    }
    .tool-picker-groups {
      display: flex;
      flex-direction: column;
      gap: 12px;
      max-height: 460px;
      overflow-y: auto;
      padding-right: 4px;
    }
    .tool-group {
      background: var(--panel);
      border: 1px solid var(--border-subtle);
      border-radius: 10px;
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .tool-group-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      padding-bottom: 6px;
      border-bottom: 1px solid var(--border-subtle);
    }
    .tool-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      padding: 7px 8px;
      border-radius: 8px;
      border: 1px solid var(--border-subtle);
      background: var(--panel-2);
    }
    .tool-row-info {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
      flex: 1 1 260px;
    }
    .tool-row-name {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      font-weight: 700;
      font-size: 13px;
    }
    .tool-row-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    .hint-list {
      margin: 6px 0 0;
      padding-left: 18px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      font-size: 12px;
    }
    .alert-box {
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      font-size: 12px;
    }
    .alert-box.error { background: var(--danger-bg); color: var(--danger); border-color: var(--danger); }
    .alert-box.warn { background: var(--warn-bg); color: var(--warn); border-color: var(--warn); }
    .alert-box.ok { background: var(--ok-bg); color: var(--ok); border-color: var(--ok); }

    @media (forced-colors: active) {
      .panel-box, .item-card, .card-btn, .badge, dialog:modal, .side-nav {
        border: 1px solid CanvasText;
      }
      button:focus-visible, a:focus-visible, input:focus-visible, select:focus-visible {
        outline: 2px solid Highlight;
      }
    }
  </style>
</head>
<body>
  <a class="skip-link" href="#main-content">Lewati ke konten utama</a>

  <header>
    <div class="brand">
      <h1>Catenext Dashboard</h1>
      <span id="conn-pill" class="pill live"><span aria-hidden="true">●</span><span>Menghubungkan...</span></span>
      <span id="project-pill" class="pill mono"></span>
    </div>
    <div class="controls">
      <select id="epic-filter" aria-label="Filter epic">
        <option value="">Semua Epic</option>
      </select>
      <select id="persona-filter" aria-label="Filter persona">
        <option value="">Semua Persona</option>
      </select>
      <input id="search-input" type="search" placeholder="Cari task / ID / repo..." aria-label="Cari task" />
      <button id="pause-btn" type="button">Jeda Live</button>
      <button id="refresh-btn" type="button">Refresh</button>
    </div>
  </header>

  <div class="app-shell">
    <nav class="side-nav" aria-label="Menu Dashboard">
      <button type="button" class="nav-btn" data-nav="overview" aria-current="page">
        <span class="nav-label"><span aria-hidden="true">🏠</span><span>Rangkuman</span></span>
      </button>
      <button type="button" class="nav-btn" data-nav="board">
        <span class="nav-label"><span aria-hidden="true">📋</span><span>Board Kanban</span></span>
        <span id="nav-count-board" class="badge">0</span>
      </button>
      <button type="button" class="nav-btn" data-nav="approvals">
        <span class="nav-label"><span aria-hidden="true">✅</span><span>Persetujuan</span></span>
        <span id="nav-count-approvals" class="badge">0</span>
      </button>
      <button type="button" class="nav-btn" data-nav="documents">
        <span class="nav-label"><span aria-hidden="true">📄</span><span>Dokumen</span></span>
        <span id="nav-count-documents" class="badge">0</span>
      </button>
      <button type="button" class="nav-btn" data-nav="archive">
        <span class="nav-label"><span aria-hidden="true">📦</span><span>Arsip</span></span>
        <span id="nav-count-archive" class="badge">0</span>
      </button>
      <button type="button" class="nav-btn" data-nav="team">
        <span class="nav-label"><span aria-hidden="true">👥</span><span>Tim &amp; Persona</span></span>
        <span id="nav-count-team" class="badge">0</span>
      </button>
      <button type="button" class="nav-btn" data-nav="logs">
        <span class="nav-label"><span aria-hidden="true">📜</span><span>Log Aktivitas</span></span>
        <span id="nav-count-logs" class="badge">0</span>
      </button>
      <button type="button" class="nav-btn" data-nav="settings">
        <span class="nav-label"><span aria-hidden="true">⚙️</span><span>Pengaturan &amp; Health</span></span>
        <span id="nav-health-badge" class="badge">…</span>
      </button>
    </nav>

    <main id="main-content" tabindex="-1">
      <div id="live-feedback" class="feedback-banner hidden" role="status" aria-live="polite">
        <span id="live-feedback-text"></span>
        <button id="live-feedback-close" type="button">Tutup</button>
      </div>

      <section id="view-overview" data-view="overview">
        <div class="panel-box" style="margin-bottom:14px;">
          <div class="section-head">
            <h2>Rangkuman Proyek</h2>
            <span id="updated-at" class="mono muted"></span>
          </div>
          <div id="overview-project" style="margin-bottom:14px;"></div>
          <div id="overview-kpi" class="kpi-grid"></div>
        </div>

        <div id="overview-approvals-wrap" class="panel-box hidden" style="margin-bottom:14px;">
          <div class="section-head">
            <h2>Antrean Persetujuan (Pending Approvals) <span id="overview-approvals-count" class="badge">0</span></h2>
            <button type="button" data-nav="approvals">Lihat Semua Persetujuan</button>
          </div>
          <div class="approvals-note">
            <span>
              Approval (<code>DRAFT → TODO</code> &amp; <code>NEEDS_REVIEW → DONE</code>) terverifikasi snapshot. Jalur chat <strong>1 / 2 / 3</strong> &amp; CLI tetap tersedia.
            </span>
          </div>
          <div id="overview-approvals-list" class="cards-grid"></div>
        </div>

        <div class="grid-2">
          <div class="panel-box">
            <div class="section-head">
              <h2>Progres Epic Aktif</h2>
              <button type="button" data-nav="board">Buka Board Kanban</button>
            </div>
            <div id="overview-epics" style="display:flex;flex-direction:column;gap:10px;"></div>
          </div>

          <div class="panel-box">
            <div class="section-head">
              <h2>Aktivitas Terbaru</h2>
              <div style="display:flex;gap:6px;">
                <button type="button" data-nav="documents">Buka Dokumen</button>
                <button type="button" data-nav="logs">Semua Log</button>
              </div>
            </div>
            <div id="overview-events" style="display:flex;flex-direction:column;gap:8px;"></div>
          </div>
        </div>
      </section>

      <section id="view-board" data-view="board" class="panel-box hidden">
        <div class="section-head">
          <h2>Board Kanban</h2>
          <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
            <label class="toggle-pill">
              <input id="toggle-terminal" type="checkbox" />
              <span>DONE/CANCELLED</span>
            </label>
            <label class="toggle-pill">
              <input id="toggle-archived" type="checkbox" />
              <span>Arsip</span>
            </label>
          </div>
        </div>
        <div id="stats-bar" class="stats-bar" style="margin-bottom:12px;" aria-label="Ringkasan status task"></div>
        <div id="board-columns" class="board"></div>
      </section>

      <section id="view-approvals" data-view="approvals" class="panel-box hidden">
        <div class="section-head">
          <h2>Antrean Persetujuan (Pending Approvals) <span id="approvals-count" class="badge">0</span></h2>
        </div>
        <div class="approvals-note">
          <span>
            Approval (<code>DRAFT → TODO</code> &amp; <code>NEEDS_REVIEW → DONE</code>) terverifikasi snapshot. Jalur chat <strong>1 / 2 / 3</strong> &amp; CLI tetap tersedia.
          </span>
        </div>
        <div id="approvals-list" class="cards-grid"></div>
      </section>

      <section id="view-documents" data-view="documents" class="panel-box hidden">
        <div class="section-head">
          <h2>Dokumen Proyek</h2>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <select id="doc-kind-filter" aria-label="Filter jenis dokumen">
              <option value="">Semua Jenis</option>
              <option value="blueprint">blueprint</option>
              <option value="architecture">architecture</option>
              <option value="api_contract">api_contract</option>
              <option value="erd">erd</option>
              <option value="decision">decision</option>
              <option value="runbook">runbook</option>
              <option value="other">other</option>
            </select>
            <input id="doc-search-input" type="search" placeholder="Cari dokumen..." aria-label="Cari dokumen" />
          </div>
        </div>
        <div class="doc-split">
          <div id="docs-list" class="doc-list"></div>
          <div id="doc-reader" class="doc-reader">
            <div class="muted">Pilih dokumen di sebelah kiri untuk membaca isinya.</div>
          </div>
        </div>
      </section>

      <section id="view-archive" data-view="archive" class="panel-box hidden">
        <div class="section-head">
          <h2>Arsip Proyek</h2>
        </div>
        <div class="subtabs">
          <button id="archive-tab-epics" type="button" class="subtab-btn" aria-pressed="true">Epic Terarsip</button>
          <button id="archive-tab-docs" type="button" class="subtab-btn" aria-pressed="false">Dokumen Terarsip</button>
        </div>
        <div id="archive-epics-panel" class="cards-grid"></div>
        <div id="archive-docs-panel" class="doc-split hidden">
          <div id="archive-docs-list" class="doc-list"></div>
          <div id="archive-doc-reader" class="doc-reader">
            <div class="muted">Pilih dokumen terarsip untuk membaca isinya.</div>
          </div>
        </div>
      </section>

      <section id="view-team" data-view="team" class="hidden">
        <div class="panel-box" style="margin-bottom:14px;">
          <div class="section-head">
            <h2>Tim &amp; Persona Terdaftar</h2>
          </div>
          <div id="team-personas" class="cards-grid"></div>
        </div>
        <div class="panel-box">
          <div class="section-head">
            <h2>Lease / Worktree Aktif</h2>
          </div>
          <div id="leases-list" class="cards-grid"></div>
        </div>
      </section>

      <section id="view-logs" data-view="logs" class="panel-box hidden">
        <div class="section-head">
          <h2>Log Aktivitas (Live SSE)</h2>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <input id="log-actor-filter" type="search" placeholder="Filter actor..." aria-label="Filter actor event" />
            <input id="log-event-filter" type="search" placeholder="Filter event..." aria-label="Filter tipe event" />
          </div>
        </div>
        <table>
          <thead>
            <tr>
              <th>Waktu</th>
              <th>Event</th>
              <th>Actor</th>
              <th>Task</th>
              <th>Catatan</th>
            </tr>
          </thead>
          <tbody id="logs-tbody"></tbody>
        </table>
      </section>

      <section id="view-settings" data-view="settings" class="hidden">
        <div class="panel-box" style="margin-bottom:14px;">
          <div class="section-head">
            <h2>Status Kesehatan Proyek (Health)</h2>
            <button id="settings-refresh-btn" type="button">Muat Ulang Health</button>
          </div>
          <div id="settings-health-summary" class="kpi-grid" style="margin-bottom:10px;"></div>
          <div id="settings-health-hints"></div>
        </div>

        <div class="panel-box" id="settings-primary-section">
          <div class="section-head">
            <h2>Pengaturan Utama</h2>
            <span class="muted">Divalidasi via <code>CatenextConfigSchema</code> dengan pratinjau diff sebelum disimpan ke <code>.catenext/config.yaml</code>.</span>
          </div>

          <div style="margin-bottom:16px;">
            <div class="section-head" style="margin-bottom:8px;">
              <h3>Preset Alur Kerja Cepat</h3>
              <span class="muted">Pilih preset untuk mengisi pengaturan di bawah secara otomatis, lalu klik Pratinjau Perubahan.</span>
            </div>
            <div id="settings-presets" class="cards-grid"></div>
          </div>

          <form id="settings-form" style="display:flex;flex-direction:column;gap:14px;">
            <div class="settings-grid">
              <div class="item-card">
                <h3 class="item-title">Gaya Kerja Agent (Work Style)</h3>
                <div class="form-field">
                  <label for="set-work-style">Work Style</label>
                  <select id="set-work-style">
                    <option value="lean">lean — Ringkas &amp; hemat token (jawaban singkat, fokus eksekusi)</option>
                    <option value="balanced">balanced — Seimbang (penjelasan cukup, langkah jelas)</option>
                    <option value="thorough">thorough — Mendalam (analisis rinci, verifikasi ekstra)</option>
                  </select>
                  <div class="field-hint">
                    Mengatur seberapa ringkas atau detail instruksi kerja agent. Perubahan <code>work_style</code> berlaku penuh pada <code>AGENTS.md</code> / stubs setelah menjalankan <code>catenext sync</code>.
                  </div>
                  <div id="set-work-style-note" class="alert-box warn hidden"></div>
                </div>
              </div>

              <div class="item-card">
                <h3 class="item-title">MCP Server</h3>
                <div class="form-field">
                  <label for="set-mcp-profile">MCP Profile</label>
                  <select id="set-mcp-profile">
                    <option value="minimal">minimal — Tool inti saja (paling hemat token)</option>
                    <option value="standard">standard — Paket default lengkap untuk kerja harian</option>
                    <option value="full">full — Semua tool aktif tanpa pembatasan profil</option>
                    <option value="code-intel">code-intel — Fokus peta kode &amp; analisis simbol</option>
                  </select>
                  <div class="field-hint">
                    Menentukan paket tool MCP bawaan yang langsung terlihat oleh agent.
                  </div>
                </div>
                <div class="form-field">
                  <label for="set-mcp-root-strategy">Root Strategy</label>
                  <select id="set-mcp-root-strategy">
                    <option value="auto">auto — Ikuti workspace IDE otomatis, fallback ke repo lokal</option>
                    <option value="client_roots">client_roots — Gunakan daftar folder dari IDE/client</option>
                    <option value="fixed">fixed — Kunci ke satu folder repo tempat MCP dijalankan</option>
                  </select>
                  <div class="field-hint">
                    Mengatur cara server MCP mendeteksi folder proyek yang sedang dibuka.
                  </div>
                </div>
              </div>

              <div class="item-card">
                <h3 class="item-title">Isolation (Isolasi Git)</h3>
                <div class="form-field">
                  <label for="set-iso-mode">Isolation Mode</label>
                  <select id="set-iso-mode">
                    <option value="inplace">inplace — Langsung di checkout utama (mudah untuk pemula)</option>
                    <option value="epic">epic — 1 git worktree per epic (aman &amp; terisolasi)</option>
                    <option value="task">task — 1 git worktree per task (cocok untuk kerja paralel)</option>
                  </select>
                  <div class="field-hint">
                    Menentukan apakah agent mengedit langsung di folder repo utama atau di git worktree terpisah.
                  </div>
                </div>
                <div class="form-field">
                  <label for="set-iso-max-parallel">Max Parallel (inplace, 1–8)</label>
                  <input id="set-iso-max-parallel" type="number" min="1" max="8" value="2" />
                  <div class="field-hint">
                    Batas jumlah agent coding yang boleh bekerja bersamaan pada mode <code>inplace</code>.
                  </div>
                </div>
                <div class="form-field">
                  <label for="set-iso-max-worktrees">Max Worktrees (1–32)</label>
                  <input id="set-iso-max-worktrees" type="number" min="1" max="32" value="2" />
                  <div class="field-hint">
                    Batas maksimal folder git worktree aktif secara bersamaan (untuk mode <code>epic</code>/<code>task</code>).
                  </div>
                </div>
                <div class="form-field">
                  <label class="toggle-pill">
                    <input id="set-iso-epic-branch" type="checkbox" checked />
                    <span>Gunakan epic container branch (inplace)</span>
                  </label>
                  <div class="field-hint">
                    Mengelompokkan commit satu epic ke dalam satu branch khusus sebelum digabung ke branch utama.
                  </div>
                </div>
              </div>

              <div class="item-card">
                <h3 class="item-title">Approval Gate</h3>
                <div class="form-field">
                  <label for="set-approval-mode">Approval Mode</label>
                  <select id="set-approval-mode">
                    <option value="terminal">terminal — Default aman lewat CLI atau dashboard ini</option>
                    <option value="chat">chat — Minta persetujuan di chat (fallback 1 / 2 / 3)</option>
                  </select>
                  <div class="field-hint">
                    Persetujuan <code>DRAFT → TODO</code> dan <code>NEEDS_REVIEW → DONE</code> selalu membutuhkan konfirmasi eksplisit manusia, tidak pernah otomatis.
                  </div>
                </div>
              </div>
            </div>

            <details id="settings-advanced" class="advanced-details">
              <summary class="advanced-summary">
                <span>Pengaturan Lanjutan (Opsional)</span>
                <span class="muted">Compact mode, modul MCP, dan Visual MCP Tool Picker</span>
              </summary>
              <div class="advanced-body">
                <div class="settings-grid">
                  <div class="item-card">
                    <h3 class="item-title">Compact Mode (Paginasi Tool)</h3>
                    <div class="form-field">
                      <label for="set-mcp-compact">Compact Mode</label>
                      <select id="set-mcp-compact">
                        <option value="auto">auto — Paginasi otomatis sesuai budget role (rekomendasi)</option>
                        <option value="always">always — Selalu pecah daftar tool agar hemat token</option>
                        <option value="off">off — Kirim seluruh daftar tool sekaligus tanpa paginasi</option>
                      </select>
                      <div class="field-hint">
                        Mengatur pemecahan daftar tool MCP agar tidak membebani jendela konteks awal agent.
                      </div>
                    </div>
                  </div>

                  <div class="item-card">
                    <h3 class="item-title">Modul MCP Aktif</h3>
                    <div class="form-field">
                      <div class="settings-checks">
                        <label class="toggle-pill"><input id="set-mod-graph" type="checkbox" checked /><span>graph (peta kode)</span></label>
                        <label class="toggle-pill"><input id="set-mod-docs" type="checkbox" checked /><span>docs (dokumen)</span></label>
                        <label class="toggle-pill"><input id="set-mod-review" type="checkbox" checked /><span>review (antrean review)</span></label>
                        <label class="toggle-pill"><input id="set-mod-worktree" type="checkbox" checked /><span>worktree (git worktree)</span></label>
                        <label class="toggle-pill"><input id="set-mod-personas" type="checkbox" checked /><span>personas (tim agent)</span></label>
                        <label class="toggle-pill"><input id="set-mod-skills" type="checkbox" checked /><span>skills (skill repo)</span></label>
                      </div>
                      <div class="field-hint">
                        Matikan satu grup fitur MCP sekaligus jika tidak dipakai. Status tiap tool di bawah akan langsung diperbarui.
                      </div>
                    </div>
                  </div>
                </div>

                <div class="item-card" id="mcp-tool-picker">
                  <div class="section-head" style="margin-bottom:4px;">
                    <div>
                      <h3 class="item-title">Visual MCP Tool Picker</h3>
                      <div class="field-hint">
                        Klik tombol pada tiap tool untuk menambahkan (<code>include_tools</code>) atau mematikan (<code>exclude_tools</code>) tanpa perlu menghafal nama tool.
                      </div>
                    </div>
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                      <span id="mcp-tool-summary" class="badge">Memuat katalog tool...</span>
                      <button id="mcp-tool-reset-btn" type="button">Reset Pilihan Manual</button>
                    </div>
                  </div>
                  <div class="tool-picker-toolbar">
                    <input id="mcp-tool-search" type="search" placeholder="Cari nama tool atau fungsi..." aria-label="Cari tool MCP" />
                    <select id="mcp-tool-module-filter" aria-label="Filter modul tool MCP">
                      <option value="">Semua Modul</option>
                      <option value="core">core</option>
                      <option value="graph">graph</option>
                      <option value="docs">docs</option>
                      <option value="review">review</option>
                      <option value="worktree">worktree</option>
                      <option value="personas">personas</option>
                      <option value="skills">skills</option>
                    </select>
                    <select id="mcp-tool-state-filter" aria-label="Filter status tool MCP">
                      <option value="">Semua Status</option>
                      <option value="active">Aktif</option>
                      <option value="inactive">Nonaktif / Dimatikan</option>
                      <option value="override">Override Manual</option>
                    </select>
                  </div>
                  <div id="mcp-tool-picker-list" class="tool-picker-groups"></div>
                </div>
              </div>
            </details>

            <div class="approval-actions">
              <button id="settings-preview-btn" type="button" class="btn-primary">Pratinjau Perubahan</button>
              <button id="settings-save-btn" type="button" class="btn-approve" disabled>Simpan ke config.yaml</button>
            </div>

            <div id="settings-errors" class="alert-box error hidden" role="alert"></div>
            <div id="settings-warnings" class="alert-box warn hidden" role="status"></div>
            <div id="settings-preview-box" class="hidden">
              <div class="section-head" style="margin-bottom:6px;">
                <h3>Pratinjau Diff (.catenext/config.yaml)</h3>
                <span id="settings-preview-status" class="badge ready">Valid</span>
              </div>
              <pre id="settings-preview-diff"></pre>
            </div>
          </form>
        </div>
      </section>
    </main>
  </div>

  <dialog id="detail-modal" aria-labelledby="detail-title">
    <div class="dialog-shell">
      <div class="dialog-head">
        <div>
          <div id="detail-status" class="meta"></div>
          <h2 id="detail-title">Detail Task</h2>
          <div id="detail-id" class="mono muted"></div>
        </div>
        <button id="detail-close" type="button" autofocus>Tutup</button>
      </div>
      <div id="detail-body" class="dialog-body"></div>
    </div>
  </dialog>

  <dialog id="revise-modal" aria-labelledby="revise-title">
    <div class="dialog-shell">
      <div class="dialog-head">
        <div>
          <h2 id="revise-title">Minta Revisi Task</h2>
          <div id="revise-subtitle" class="muted"></div>
        </div>
        <button id="revise-close" type="button">Tutup</button>
      </div>
      <form id="revise-form" class="dialog-body">
        <div class="form-field">
          <label for="revise-feedback">Catatan revisi untuk agent (minimal 5 karakter)</label>
          <textarea id="revise-feedback" name="feedback" rows="4" minlength="5" required placeholder="Jelaskan perbaikan yang diperlukan agar task dikembalikan ke TODO..."></textarea>
        </div>
        <div id="revise-error" class="form-error" aria-live="polite"></div>
        <div class="dialog-actions">
          <button id="revise-cancel" type="button">Batal</button>
          <button id="revise-submit" type="submit" class="btn-revise">Kirim Revisi</button>
        </div>
      </form>
    </div>
  </dialog>

  ${scriptTag}
    const BOOT = ${bootstrap};
    const STATUS_ICONS = {
      DRAFT: "✎",
      TODO: "○",
      IN_PROGRESS: "▶",
      NEEDS_REVIEW: "⚑",
      BLOCKED: "✕",
      DONE: "✓",
      CANCELLED: "⊘"
    };
    const BASE_COLUMNS = ["DRAFT", "TODO", "IN_PROGRESS", "NEEDS_REVIEW", "BLOCKED"];
    const TERMINAL_COLUMNS = ["DONE", "CANCELLED"];

    const state = {
      snapshot: null,
      activeMenu: "overview",
      archiveTab: "epics",
      epic: BOOT.initialEpic || "",
      persona: "",
      search: "",
      docKind: "",
      docSearch: "",
      selectedDocSlug: null,
      selectedArchiveDocSlug: null,
      showTerminal: false,
      includeArchived: false,
      paused: false,
      logActor: "",
      logEvent: "",
      source: null,
      pollTimer: null,
      activeTaskDetailId: null,
      pendingRevise: null,
      mutating: false,
      settingsData: null,
      settingsPreviewOk: false,
      workStyleAvailable: false,
      mcpIncludeTools: new Set(),
      mcpExcludeTools: new Set(),
      toolSearch: "",
      toolModuleFilter: "",
      toolStateFilter: ""
    };

    function esc(v) {
      return String(v ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    }

    function shortId(id) {
      return String(id || "").slice(0, 8);
    }

    function fmtTime(iso) {
      if (!iso) return "-";
      const d = new Date(iso);
      return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
    }

    function fmtBytes(bytes) {
      const n = Number(bytes || 0);
      if (n < 1024) return n + " B";
      return (n / 1024).toFixed(1) + " KB";
    }

    function statusBadge(status) {
      const icon = STATUS_ICONS[status] || "•";
      return '<span class="badge status-' + esc(status) + '"><span aria-hidden="true">' + esc(icon) + '</span><span>' + esc(status) + '</span></span>';
    }

    function renderInlineMd(raw) {
      const parts = String(raw || "").split(/(\`[^\`]+\`)/g);
      return parts.map((part) => {
        if (part.startsWith("\`") && part.endsWith("\`") && part.length >= 2) {
          return "<code>" + esc(part.slice(1, -1)) + "</code>";
        }
        return esc(part).replace(/\\*\\*([^*]+)\\*\\*/g, "<strong>$1</strong>");
      }).join("");
    }

    function renderSafeMarkdown(md) {
      const lines = String(md || "").replace(/\\r\\n/g, "\\n").split("\\n");
      const out = [];
      let inCode = false;
      let codeBuf = [];
      let listTag = null;

      const closeList = () => {
        if (listTag) {
          out.push("</" + listTag + ">");
          listTag = null;
        }
      };

      for (const line of lines) {
        if (line.trim().startsWith("\`\`\`")) {
          closeList();
          if (inCode) {
            out.push("<pre><code>" + esc(codeBuf.join("\\n")) + "</code></pre>");
            codeBuf = [];
            inCode = false;
          } else {
            inCode = true;
          }
          continue;
        }
        if (inCode) {
          codeBuf.push(line);
          continue;
        }
        const trimmed = line.trim();
        if (!trimmed) {
          closeList();
          continue;
        }
        const headingMatch = trimmed.match(/^(#{1,4})\\s+(.+)$/);
        if (headingMatch) {
          closeList();
          const level = headingMatch[1].length <= 2 ? "h3" : "h4";
          out.push("<" + level + ">" + renderInlineMd(headingMatch[2]) + "</" + level + ">");
          continue;
        }
        if (trimmed.startsWith("> ")) {
          closeList();
          out.push("<blockquote>" + renderInlineMd(trimmed.slice(2)) + "</blockquote>");
          continue;
        }
        if (/^[-*]\\s+/.test(trimmed)) {
          if (listTag !== "ul") { closeList(); listTag = "ul"; out.push("<ul>"); }
          out.push("<li>" + renderInlineMd(trimmed.replace(/^[-*]\\s+/, "")) + "</li>");
          continue;
        }
        if (/^\\d+\\.\\s+/.test(trimmed)) {
          if (listTag !== "ol") { closeList(); listTag = "ol"; out.push("<ol>"); }
          out.push("<li>" + renderInlineMd(trimmed.replace(/^\\d+\\.\\s+/, "")) + "</li>");
          continue;
        }
        closeList();
        out.push("<p>" + renderInlineMd(trimmed) + "</p>");
      }
      closeList();
      if (inCode) {
        out.push("<pre><code>" + esc(codeBuf.join("\\n")) + "</code></pre>");
      }
      return out.join("");
    }

    function setConn(icon, label, cls) {
      const el = document.getElementById("conn-pill");
      el.className = "pill " + cls;
      el.innerHTML = '<span aria-hidden="true">' + esc(icon) + '</span><span>' + esc(label) + '</span>';
    }

    function showFeedback(kind, message) {
      const banner = document.getElementById("live-feedback");
      document.getElementById("live-feedback-text").textContent = message;
      banner.className = "feedback-banner " + kind;
    }

    function hideFeedback() {
      document.getElementById("live-feedback").classList.add("hidden");
    }

    function switchMenu(menu) {
      state.activeMenu = menu;
      for (const btn of document.querySelectorAll(".nav-btn[data-nav]")) {
        const isCur = btn.getAttribute("data-nav") === menu;
        if (isCur) btn.setAttribute("aria-current", "page");
        else btn.removeAttribute("aria-current");
      }
      for (const sec of document.querySelectorAll("main > section[data-view]")) {
        sec.classList.toggle("hidden", sec.getAttribute("data-view") !== menu);
      }
      if (menu === "settings") {
        void loadSettings();
      }
    }

    function filteredTasks() {
      if (!state.snapshot) return [];
      const q = state.search.trim().toLowerCase();
      return state.snapshot.tasks.filter((t) => {
        if (state.persona && t.persona !== state.persona) return false;
        if (!q) return true;
        return (
          t.title.toLowerCase().includes(q) ||
          t.id.toLowerCase().includes(q) ||
          (t.persona || "").toLowerCase().includes(q) ||
          (t.target_repo || "").toLowerCase().includes(q)
        );
      });
    }

    function renderApprovalCard(a) {
      const transition = a.status === "DRAFT" ? "DRAFT → TODO" : "NEEDS_REVIEW → DONE";
      const metaLines = [];
      if (a.branch) metaLines.push('<div><span class="muted">Branch:</span> <span class="mono">' + esc(a.branch) + '</span></div>');
      if (a.sha) metaLines.push('<div><span class="muted">SHA:</span> <span class="mono">' + esc(a.sha) + '</span></div>');
      if (a.verify_command) metaLines.push('<div><span class="muted">Verify:</span> <span class="mono">' + esc(a.verify_command) + '</span></div>');
      if (a.handoff_notes) metaLines.push('<div><span class="muted">Handoff:</span> ' + esc(a.handoff_notes) + '</div>');

      const reviseBtn = a.status === "NEEDS_REVIEW"
        ? '<button type="button" class="btn-revise" data-revise-task="' + esc(a.task_id) + '" data-snapshot="' + esc(a.approval_snapshot) + '" data-title="' + esc(a.title) + '">Revise</button>'
        : "";

      return (
        '<article class="item-card">' +
          '<div class="meta">' +
            statusBadge(a.status) +
            '<span class="badge">' + esc(transition) + '</span>' +
            (a.stale ? '<span class="badge stale">⚠ stale</span>' : '') +
            '<span class="mono">' + esc(shortId(a.task_id)) + '</span>' +
          '</div>' +
          '<h3 class="item-title">' + esc(a.title) + '</h3>' +
          '<div class="muted">' + esc(a.summary) + '</div>' +
          (metaLines.length ? '<div class="kv-list">' + metaLines.join("") + '</div>' : '') +
          '<div class="approval-actions">' +
            '<button type="button" class="btn-approve" data-approve-task="' + esc(a.task_id) + '" data-snapshot="' + esc(a.approval_snapshot) + '" data-action="' + esc(a.action) + '">Approve</button>' +
            reviseBtn +
            '<button type="button" data-task-id="' + esc(a.task_id) + '">Detail</button>' +
          '</div>' +
        '</article>'
      );
    }

    function renderFiltersAndCounts() {
      if (!state.snapshot) return;
      const snap = state.snapshot;
      document.getElementById("project-pill").textContent = (snap.project && snap.project.name) || snap.project_id;
      document.getElementById("updated-at").textContent = "Update: " + fmtTime(snap.generated_at);

      const epicSel = document.getElementById("epic-filter");
      epicSel.innerHTML = '<option value="">Semua Epic</option>' +
        snap.epics.map((e) => '<option value="' + esc(e.id) + '">' + esc(e.title) + '</option>').join("");
      epicSel.value = state.epic;

      const personaSel = document.getElementById("persona-filter");
      personaSel.innerHTML = '<option value="">Semua Persona</option>' +
        snap.personas.map((p) => '<option value="' + esc(p.alias) + '">' + esc(p.alias) + ' (' + esc(p.role) + ')</option>').join("");
      personaSel.value = state.persona;

      document.getElementById("nav-count-board").textContent = String(filteredTasks().length);
      document.getElementById("nav-count-approvals").textContent = String((snap.approvals || []).length);
      document.getElementById("nav-count-documents").textContent = String((snap.documents || []).length);
      document.getElementById("nav-count-archive").textContent = String((snap.archived_epics || []).length + (snap.archived_documents || []).length);
      document.getElementById("nav-count-team").textContent = String((snap.personas || []).length);
      document.getElementById("nav-count-logs").textContent = String((snap.events || []).length);
    }

    function renderOverview() {
      if (!state.snapshot) return;
      const snap = state.snapshot;
      const p = snap.project || {};
      const totals = snap.status_totals || {};
      const totalTasks = Object.values(totals).reduce((acc, n) => acc + Number(n || 0), 0);

      const stacks = (p.stack || []).map((s) => '<span class="badge">' + esc(s) + '</span>').join("");
      const platforms = (p.platforms || []).map((pl) => '<span class="badge">' + esc(pl) + '</span>').join("");
      const roots = (p.workspace_roots || []).map((r) =>
        '<span class="badge mono">' + esc(r.label || r.id) + ': ' + esc(r.path) + (r.owner_persona ? ' (@' + esc(r.owner_persona) + ')' : '') + '</span>'
      ).join("");

      document.getElementById("overview-project").innerHTML =
        '<div class="item-card">' +
          '<div class="meta">' +
            '<strong>' + esc(p.name || snap.project_id) + '</strong>' +
            (p.repo ? '<span class="badge">Repo: ' + esc(p.repo) + '</span>' : '') +
            (p.layout ? '<span class="badge">Layout: ' + esc(p.layout) + '</span>' : '') +
            (p.isolation_mode ? '<span class="badge">Isolation: ' + esc(p.isolation_mode) + '</span>' : '') +
          '</div>' +
          (stacks ? '<div class="meta"><span class="muted">Stack:</span>' + stacks + '</div>' : '') +
          (platforms ? '<div class="meta"><span class="muted">Platform:</span>' + platforms + '</div>' : '') +
          (roots ? '<div class="meta"><span class="muted">Workspace:</span>' + roots + '</div>' : '') +
        '</div>';

      const kpis = [
        { label: "Total Task", value: totalTasks },
        { label: "Pending Approval", value: (snap.approvals || []).length },
        { label: "In Progress", value: totals.IN_PROGRESS || 0 },
        { label: "Done", value: totals.DONE || 0 },
        { label: "Blocked", value: totals.BLOCKED || 0 },
        { label: "Dokumen Aktif", value: (snap.documents || []).length },
        { label: "Epic Aktif", value: (snap.epics || []).length }
      ];
      document.getElementById("overview-kpi").innerHTML = kpis.map((k) =>
        '<div class="kpi-card"><div class="kpi-value">' + esc(k.value) + '</div><div class="kpi-label">' + esc(k.label) + '</div></div>'
      ).join("");

      const approvals = snap.approvals || [];
      const wrap = document.getElementById("overview-approvals-wrap");
      wrap.classList.toggle("hidden", approvals.length === 0);
      document.getElementById("overview-approvals-count").textContent = String(approvals.length);
      document.getElementById("overview-approvals-list").innerHTML = approvals.slice(0, 4).map(renderApprovalCard).join("");

      const epicsEl = document.getElementById("overview-epics");
      if (!snap.epics || snap.epics.length === 0) {
        epicsEl.innerHTML = '<div class="muted">Belum ada epic aktif.</div>';
      } else {
        epicsEl.innerHTML = snap.epics.map((ep) => {
          const c = ep.counts || {};
          const epTotal = Object.values(c).reduce((a, b) => a + Number(b || 0), 0);
          const done = Number(c.DONE || 0);
          const pct = epTotal > 0 ? Math.round((done / epTotal) * 100) : 0;
          const desc = (ep.summary && ep.summary.overview) || ep.description || "";
          return (
            '<div class="item-card">' +
              '<div class="section-head" style="margin-bottom:4px;">' +
                '<h3 class="item-title">' + esc(ep.title) + '</h3>' +
                '<span class="badge">' + done + ' / ' + epTotal + ' DONE (' + pct + '%)</span>' +
              '</div>' +
              '<div class="progress-track"><div class="progress-fill" style="width:' + pct + '%;"></div></div>' +
              (desc ? '<div class="muted">' + esc(desc) + '</div>' : '') +
              '<div class="meta">' +
                '<span class="badge status-TODO">○ ' + (c.TODO || 0) + '</span>' +
                '<span class="badge status-IN_PROGRESS">▶ ' + (c.IN_PROGRESS || 0) + '</span>' +
                '<span class="badge status-NEEDS_REVIEW">⚑ ' + (c.NEEDS_REVIEW || 0) + '</span>' +
                '<button type="button" data-open-epic-board="' + esc(ep.id) + '" style="margin-left:auto;">Buka di Board</button>' +
              '</div>' +
            '</div>'
          );
        }).join("");
      }

      const evEl = document.getElementById("overview-events");
      const latest = (snap.events || []).slice(0, 5);
      evEl.innerHTML = latest.length === 0
        ? '<div class="muted">Belum ada aktivitas tercatat.</div>'
        : latest.map((ev) =>
            '<button type="button" class="card-btn" style="margin-bottom:0;" data-task-id="' + esc(ev.task_id) + '">' +
              '<div class="meta"><span class="badge">' + esc(ev.event) + '</span><span>' + esc(ev.actor) + '</span><span class="mono">' + esc(fmtTime(ev.created_at)) + '</span></div>' +
              '<div style="font-weight:600;margin-top:3px;">' + esc(ev.task_title || shortId(ev.task_id)) + '</div>' +
              (ev.note ? '<div class="muted">' + esc(ev.note) + '</div>' : '') +
            '</button>'
          ).join("");
    }

    function renderBoard() {
      const bar = document.getElementById("stats-bar");
      const board = document.getElementById("board-columns");
      if (!state.snapshot) { bar.innerHTML = ""; board.innerHTML = ""; return; }

      const counts = state.snapshot.status_totals || {};
      bar.innerHTML = [...BASE_COLUMNS, ...TERMINAL_COLUMNS].map((st) =>
        '<div class="stat-chip"><span aria-hidden="true">' + esc(STATUS_ICONS[st] || "•") + '</span><span>' + esc(st) + '</span><strong>' + (counts[st] || 0) + '</strong></div>'
      ).join("");

      const tasks = filteredTasks();
      const cols = (state.showTerminal || state.includeArchived) ? [...BASE_COLUMNS, ...TERMINAL_COLUMNS] : BASE_COLUMNS;

      board.innerHTML = cols.map((status) => {
        const items = tasks.filter((t) => t.status === status);
        const cards = items.length === 0
          ? '<div class="muted">Kosong</div>'
          : items.map((t) => {
              const tags = [];
              if (t.persona) tags.push('<span class="badge">@' + esc(t.persona) + '</span>');
              if (t.target_repo) tags.push('<span class="badge">' + esc(t.target_repo) + '</span>');
              if (t.is_ready) tags.push('<span class="badge ready">✓ ready</span>');
              if (t.is_stale) tags.push('<span class="badge stale">⚠ stale</span>');
              if (t.blocker) tags.push('<span class="badge blocked">✕ blocked</span>');
              if (t.archived_at) tags.push('<span class="badge">arsip</span>');
              if (t.revision_count > 0) tags.push('<span class="badge">rev ' + t.revision_count + '</span>');
              return (
                '<button type="button" class="card-btn" data-task-id="' + esc(t.id) + '">' +
                  '<div class="card-title">' + esc(t.title) + '</div>' +
                  '<div class="meta"><span class="mono">' + esc(shortId(t.id)) + '</span>' + tags.join("") + '</div>' +
                '</button>'
              );
            }).join("");
        return '<div class="col"><div class="col-head">' + statusBadge(status) + '<span class="muted">' + items.length + '</span></div><div class="col-cards">' + cards + '</div></div>';
      }).join("");
    }

    function renderApprovalsView() {
      const approvals = (state.snapshot && state.snapshot.approvals) || [];
      document.getElementById("approvals-count").textContent = String(approvals.length);
      document.getElementById("approvals-list").innerHTML = approvals.length === 0
        ? '<div class="muted">Tidak ada task menunggu persetujuan saat ini.</div>'
        : approvals.map(renderApprovalCard).join("");
    }

    function renderDocumentsView() {
      if (!state.snapshot) return;
      const docs = state.snapshot.documents || [];
      const kindQ = state.docKind;
      const q = state.docSearch.trim().toLowerCase();
      const filtered = docs.filter((d) => {
        if (kindQ && d.kind !== kindQ) return false;
        if (!q) return true;
        return d.title.toLowerCase().includes(q) || d.slug.toLowerCase().includes(q) || (d.excerpt || "").toLowerCase().includes(q);
      });

      const listEl = document.getElementById("docs-list");
      listEl.innerHTML = filtered.length === 0
        ? '<div class="muted">Tidak ada dokumen yang cocok.</div>'
        : filtered.map((d) =>
            '<button type="button" class="card-btn' + (state.selectedDocSlug === d.slug ? ' selected' : '') + '" data-doc-slug="' + esc(d.slug) + '" data-doc-target="main">' +
              '<div class="card-title">' + esc(d.title) + '</div>' +
              '<div class="meta">' +
                '<span class="badge">' + esc(d.kind) + '</span>' +
                '<span class="badge">v' + esc(d.version) + '</span>' +
                '<span>' + esc(d.updated_by) + '</span>' +
                '<span>' + esc(fmtBytes(d.size)) + '</span>' +
              '</div>' +
              (d.excerpt ? '<div class="muted" style="margin-top:4px;">' + esc(d.excerpt) + '</div>' : '') +
            '</button>'
          ).join("");
    }

    async function loadDocumentDetail(slug, target) {
      const readerId = target === "archive" ? "archive-doc-reader" : "doc-reader";
      const reader = document.getElementById(readerId);
      if (target === "archive") state.selectedArchiveDocSlug = slug;
      else state.selectedDocSlug = slug;
      renderDocumentsView();
      renderArchiveView();

      reader.innerHTML = '<div class="muted">Memuat dokumen...</div>';
      try {
        const res = await fetch("/api/documents/" + encodeURIComponent(slug));
        if (!res.ok) {
          reader.innerHTML = '<div class="muted">Dokumen tidak ditemukan.</div>';
          return;
        }
        const doc = await res.json();
        reader.innerHTML =
          '<div class="meta" style="margin-bottom:8px;">' +
            '<span class="badge">' + esc(doc.kind) + '</span>' +
            '<span class="badge">v' + esc(doc.version) + '</span>' +
            '<span class="mono">' + esc(doc.slug) + '</span>' +
            '<span>Oleh: ' + esc(doc.updated_by) + '</span>' +
            '<span>Update: ' + esc(fmtTime(doc.updated_at)) + '</span>' +
            '<span>' + esc(fmtBytes(doc.size)) + '</span>' +
          '</div>' +
          '<h3 style="margin:0 0 10px;">' + esc(doc.title) + '</h3>' +
          '<div class="md-body">' + renderSafeMarkdown(doc.content) + '</div>';
      } catch {
        reader.innerHTML = '<div class="muted">Gagal memuat isi dokumen.</div>';
      }
    }

    function renderArchiveView() {
      if (!state.snapshot) return;
      const isEpics = state.archiveTab === "epics";
      document.getElementById("archive-tab-epics").setAttribute("aria-pressed", String(isEpics));
      document.getElementById("archive-tab-docs").setAttribute("aria-pressed", String(!isEpics));
      document.getElementById("archive-epics-panel").classList.toggle("hidden", !isEpics);
      document.getElementById("archive-docs-panel").classList.toggle("hidden", isEpics);

      const archEpics = state.snapshot.archived_epics || [];
      document.getElementById("archive-epics-panel").innerHTML = archEpics.length === 0
        ? '<div class="muted">Belum ada epic yang diarsipkan.</div>'
        : archEpics.map((ep) => {
            const s = ep.summary;
            const c = ep.counts || {};
            const decisions = s && s.key_decisions && s.key_decisions.length
              ? '<div><strong>Keputusan:</strong> ' + esc(s.key_decisions.join("; ")) + '</div>' : "";
            const outcomes = s && s.outcomes && s.outcomes.length
              ? '<div><strong>Hasil:</strong> ' + esc(s.outcomes.join("; ")) + '</div>' : "";
            const risks = s && s.unresolved_risks && s.unresolved_risks.length
              ? '<div><strong>Risiko tersisa:</strong> ' + esc(s.unresolved_risks.join("; ")) + '</div>' : "";
            return (
              '<article class="item-card">' +
                '<div class="meta"><span class="badge">Arsip</span><span class="mono">' + esc(fmtTime(ep.archived_at)) + '</span></div>' +
                '<h3 class="item-title">' + esc(ep.title) + '</h3>' +
                '<div class="meta"><span class="badge status-DONE">✓ ' + (c.DONE || 0) + ' DONE</span><span class="badge">' + (c.CANCELLED || 0) + ' CANCELLED</span></div>' +
                (s && s.overview ? '<div class="muted">' + esc(s.overview) + '</div>' : '') +
                (decisions || outcomes || risks ? '<div class="kv-list">' + decisions + outcomes + risks + '</div>' : '') +
              '</article>'
            );
          }).join("");

      const archDocs = state.snapshot.archived_documents || [];
      document.getElementById("archive-docs-list").innerHTML = archDocs.length === 0
        ? '<div class="muted">Belum ada dokumen yang diarsipkan.</div>'
        : archDocs.map((d) =>
            '<button type="button" class="card-btn' + (state.selectedArchiveDocSlug === d.slug ? ' selected' : '') + '" data-doc-slug="' + esc(d.slug) + '" data-doc-target="archive">' +
              '<div class="card-title">' + esc(d.title) + '</div>' +
              '<div class="meta"><span class="badge">' + esc(d.kind) + '</span><span class="badge">v' + esc(d.version) + '</span><span>' + esc(fmtTime(d.archived_at)) + '</span></div>' +
            '</button>'
          ).join("");
    }

    function renderTeamView() {
      if (!state.snapshot) return;
      const personas = state.snapshot.personas || [];
      const tasks = state.snapshot.tasks || [];
      document.getElementById("team-personas").innerHTML = personas.length === 0
        ? '<div class="muted">Belum ada persona terdaftar.</div>'
        : personas.map((p) => {
            const mine = tasks.filter((t) => t.persona === p.alias);
            const activeCount = mine.filter((t) => t.status === "IN_PROGRESS" || t.status === "NEEDS_REVIEW" || t.status === "TODO").length;
            const rulesHtml = (p.rules && p.rules.length)
              ? '<ul style="margin:4px 0 0;padding-left:18px;font-size:12px;color:var(--muted);">' + p.rules.map((r) => '<li>' + esc(r) + '</li>').join("") + '</ul>'
              : '<div class="muted">Tidak ada aturan khusus.</div>';
            return (
              '<article class="item-card">' +
                '<div class="section-head" style="margin-bottom:2px;">' +
                  '<h3 class="item-title">@' + esc(p.alias) + ' <span class="muted">(' + esc(p.role) + ')</span></h3>' +
                  '<button type="button" data-filter-persona="' + esc(p.alias) + '">' + activeCount + ' task aktif</button>' +
                '</div>' +
                '<div class="meta"><span class="muted">Repo:</span>' + (p.repos || []).map((r) => '<span class="badge">' + esc(r) + '</span>').join("") + '</div>' +
                rulesHtml +
              '</article>'
            );
          }).join("");

      const leases = state.snapshot.leases || [];
      document.getElementById("leases-list").innerHTML = leases.length === 0
        ? '<div class="muted">Tidak ada lease aktif.</div>'
        : leases.map((l) =>
            '<button type="button" class="card-btn" data-task-id="' + esc(l.task_id) + '">' +
              '<div class="card-title">' + esc(l.title) + '</div>' +
              '<div class="meta"><span class="badge">@' + esc(l.persona || "-") + '</span><span class="badge">' + esc(l.repo) + '</span>' + (l.branch ? '<span class="badge mono">' + esc(l.branch) + '</span>' : '') + '</div>' +
              (l.worktree_path ? '<div class="mono muted" style="margin-top:4px;">' + esc(l.worktree_path) + '</div>' : '') +
            '</button>'
          ).join("");
    }

    function renderLogsView() {
      const tbody = document.getElementById("logs-tbody");
      if (!state.snapshot) { tbody.innerHTML = ""; return; }
      const actorQ = state.logActor.trim().toLowerCase();
      const eventQ = state.logEvent.trim().toLowerCase();
      const q = state.search.trim().toLowerCase();
      const rows = (state.snapshot.events || []).filter((ev) => {
        if (actorQ && !ev.actor.toLowerCase().includes(actorQ)) return false;
        if (eventQ && !ev.event.toLowerCase().includes(eventQ)) return false;
        if (q && !(
          ev.event.toLowerCase().includes(q) ||
          ev.actor.toLowerCase().includes(q) ||
          ev.task_id.toLowerCase().includes(q) ||
          (ev.task_title || "").toLowerCase().includes(q) ||
          (ev.note || "").toLowerCase().includes(q)
        )) return false;
        return true;
      });
      tbody.innerHTML = rows.length === 0
        ? '<tr><td colspan="5" class="muted">Belum ada event yang cocok.</td></tr>'
        : rows.map((ev) =>
            '<tr class="clickable" data-task-id="' + esc(ev.task_id) + '">' +
              '<td class="mono">' + esc(fmtTime(ev.created_at)) + '</td>' +
              '<td><span class="badge">' + esc(ev.event) + '</span></td>' +
              '<td>' + esc(ev.actor) + '</td>' +
              '<td>' + esc(ev.task_title || shortId(ev.task_id)) + '</td>' +
              '<td>' + esc(ev.note || "-") + '</td>' +
            '</tr>'
          ).join("");
    }

    const MODULE_ORDER = ["core", "graph", "docs", "review", "worktree", "personas", "skills"];
    const MODULE_LABELS = {
      core: { title: "Core", desc: "Alur kerja task, epic, handoff, dan approval" },
      graph: { title: "Graph", desc: "Peta kode, simbol, dependensi, dan analisis dampak" },
      docs: { title: "Docs", desc: "Dokumen proyek lokal dan pencarian konteks" },
      review: { title: "Review", desc: "Antrean review lokal sebelum persetujuan manusia" },
      worktree: { title: "Worktree", desc: "Inspeksi status git worktree dan lease" },
      personas: { title: "Personas", desc: "Manajemen persona dan aturan tim agent" },
      skills: { title: "Skills", desc: "Muat dan simpan panduan skill repo" }
    };

    function getCurrentMcpModules() {
      return {
        graph: document.getElementById("set-mod-graph").checked,
        docs: document.getElementById("set-mod-docs").checked,
        review: document.getElementById("set-mod-review").checked,
        worktree: document.getElementById("set-mod-worktree").checked,
        personas: document.getElementById("set-mod-personas").checked,
        skills: document.getElementById("set-mod-skills").checked
      };
    }

    function getToolEffectiveState(tool) {
      const profile = document.getElementById("set-mcp-profile").value || "standard";
      const mods = getCurrentMcpModules();
      const inProfile = Array.isArray(tool.default_profiles) && tool.default_profiles.includes(profile);
      const moduleDisabled = tool.module !== "core" && mods[tool.module] === false;
      const baseEnabled = inProfile && !moduleDisabled;
      const excluded = state.mcpExcludeTools.has(tool.name);
      const included = state.mcpIncludeTools.has(tool.name);

      if (excluded) {
        return {
          code: "excluded",
          label: "Dimatikan",
          active: false,
          override: true,
          baseEnabled,
          badgeClass: "badge blocked",
          actionLabel: baseEnabled ? "Aktifkan Kembali" : "Hapus Override"
        };
      }
      if (baseEnabled) {
        return {
          code: "profile",
          label: "Aktif dari profil",
          active: true,
          override: false,
          baseEnabled,
          badgeClass: "badge ready",
          actionLabel: "Matikan"
        };
      }
      if (included) {
        return {
          code: "included",
          label: "Ditambah manual",
          active: true,
          override: true,
          baseEnabled,
          badgeClass: "badge status-TODO",
          actionLabel: "Batalkan"
        };
      }
      return {
        code: "inactive",
        label: "Nonaktif",
        active: false,
        override: false,
        baseEnabled,
        badgeClass: "badge",
        actionLabel: "Tambahkan"
      };
    }

    function toggleMcpTool(name) {
      const catalog = (state.settingsData && state.settingsData.tool_catalog) || [];
      const tool = catalog.find((t) => t.name === name);
      if (!tool) return;
      const eff = getToolEffectiveState(tool);
      if (eff.code === "excluded") {
        state.mcpExcludeTools.delete(name);
      } else if (eff.code === "included") {
        state.mcpIncludeTools.delete(name);
      } else if (eff.code === "profile") {
        state.mcpIncludeTools.delete(name);
        state.mcpExcludeTools.add(name);
      } else {
        state.mcpExcludeTools.delete(name);
        state.mcpIncludeTools.add(name);
      }
      invalidateSettingsPreview();
      renderToolPicker();
    }

    function renderToolPicker() {
      const listEl = document.getElementById("mcp-tool-picker-list");
      const summaryEl = document.getElementById("mcp-tool-summary");
      const resetBtn = document.getElementById("mcp-tool-reset-btn");
      if (!listEl || !summaryEl) return;

      const catalog = (state.settingsData && state.settingsData.tool_catalog) || [];
      if (catalog.length === 0) {
        summaryEl.textContent = "Katalog tool kosong";
        listEl.innerHTML = '<div class="muted">Belum ada katalog tool MCP yang dimuat.</div>';
        return;
      }

      let activeCount = 0;
      let includedCount = 0;
      let excludedCount = 0;
      const enriched = catalog.map((tool) => {
        const eff = getToolEffectiveState(tool);
        if (eff.active) activeCount += 1;
        if (eff.code === "included") includedCount += 1;
        if (eff.code === "excluded") excludedCount += 1;
        return { tool, eff };
      });

      summaryEl.textContent =
        "Aktif: " + activeCount + " / " + catalog.length +
        " · Ditambah manual: " + includedCount +
        " · Dimatikan: " + excludedCount;
      if (resetBtn) {
        resetBtn.disabled = state.mcpIncludeTools.size === 0 && state.mcpExcludeTools.size === 0;
      }

      const q = state.toolSearch.trim().toLowerCase();
      const modFilter = state.toolModuleFilter;
      const stateFilter = state.toolStateFilter;

      const filtered = enriched.filter(({ tool, eff }) => {
        if (modFilter && tool.module !== modFilter) return false;
        if (stateFilter === "active" && !eff.active) return false;
        if (stateFilter === "inactive" && eff.active) return false;
        if (stateFilter === "override" && !eff.override) return false;
        if (q && !(tool.name.toLowerCase().includes(q) || tool.description.toLowerCase().includes(q) || tool.module.toLowerCase().includes(q))) {
          return false;
        }
        return true;
      });

      if (filtered.length === 0) {
        listEl.innerHTML = '<div class="muted">Tidak ada tool MCP yang cocok dengan filter saat ini.</div>';
        return;
      }

      const grouped = new Map();
      for (const item of filtered) {
        const mod = item.tool.module || "core";
        if (!grouped.has(mod)) grouped.set(mod, []);
        grouped.get(mod).push(item);
      }

      const groupsHtml = [];
      for (const mod of MODULE_ORDER) {
        const items = grouped.get(mod);
        if (!items || items.length === 0) continue;
        const meta = MODULE_LABELS[mod] || { title: mod, desc: "" };
        const modActive = items.filter((i) => i.eff.active).length;
        const rowsHtml = items.map(({ tool, eff }) =>
          '<div class="tool-row" data-tool-name="' + esc(tool.name) + '">' +
            '<div class="tool-row-info">' +
              '<div class="tool-row-name">' +
                '<span class="mono">' + esc(tool.name) + '</span>' +
                '<span class="' + esc(eff.badgeClass) + '">' + esc(eff.label) + '</span>' +
              '</div>' +
              '<div class="muted">' + esc(tool.description) + '</div>' +
            '</div>' +
            '<div class="tool-row-actions">' +
              '<button type="button" data-toggle-tool="' + esc(tool.name) + '">' + esc(eff.actionLabel) + '</button>' +
            '</div>' +
          '</div>'
        ).join("");
        groupsHtml.push(
          '<div class="tool-group" data-tool-module="' + esc(mod) + '">' +
            '<div class="tool-group-head">' +
              '<div><strong>' + esc(meta.title) + '</strong> <span class="muted">— ' + esc(meta.desc) + '</span></div>' +
              '<span class="badge">' + modActive + ' / ' + items.length + ' aktif</span>' +
            '</div>' +
            rowsHtml +
          '</div>'
        );
      }
      listEl.innerHTML = groupsHtml.join("");
    }

    function readSettingsFormPayload() {
      const mods = getCurrentMcpModules();
      const disabledMods = {};
      let hasDisabledMod = false;
      for (const [k, v] of Object.entries(mods)) {
        if (v === false) {
          disabledMods[k] = false;
          hasDisabledMod = true;
        }
      }
      const includeTools = Array.from(state.mcpIncludeTools).sort();
      const excludeTools = Array.from(state.mcpExcludeTools).sort();
      const mcp = {
        profile: document.getElementById("set-mcp-profile").value,
        root_strategy: document.getElementById("set-mcp-root-strategy").value,
        compact: document.getElementById("set-mcp-compact").value
      };
      if (hasDisabledMod) mcp.modules = disabledMods;
      if (includeTools.length > 0) mcp.include_tools = includeTools;
      if (excludeTools.length > 0) mcp.exclude_tools = excludeTools;

      const maxParallel = Number(document.getElementById("set-iso-max-parallel").value);
      const maxWorktrees = Number(document.getElementById("set-iso-max-worktrees").value);
      const payload = {
        mcp,
        isolation: {
          mode: document.getElementById("set-iso-mode").value,
          max_parallel: maxParallel,
          max_worktrees: maxWorktrees,
          epic_branch: document.getElementById("set-iso-epic-branch").checked
        },
        approval: {
          mode: document.getElementById("set-approval-mode").value
        }
      };
      if (state.workStyleAvailable) {
        payload.work_style = document.getElementById("set-work-style").value;
      }
      return payload;
    }

    function invalidateSettingsPreview() {
      state.settingsPreviewOk = false;
      const saveBtn = document.getElementById("settings-save-btn");
      if (saveBtn) saveBtn.disabled = true;
    }

    function populateSettingsForm(settings) {
      if (!settings) return;
      const ws = settings.work_style || { value: null, available: false };
      state.workStyleAvailable = Boolean(ws.available);
      const wsSelect = document.getElementById("set-work-style");
      const wsNote = document.getElementById("set-work-style-note");
      if (wsSelect) {
        wsSelect.value = ws.value || "balanced";
        wsSelect.disabled = !state.workStyleAvailable;
      }
      if (wsNote) {
        if (state.workStyleAvailable) {
          wsNote.classList.add("hidden");
          wsNote.textContent = "";
        } else {
          wsNote.innerHTML = "Bagian <code>project_context</code> belum ada di <code>.catenext/config.yaml</code>. Jalankan <code>catenext init --reconfigure</code> terlebih dahulu agar <code>work_style</code> dapat diubah dari sini.";
          wsNote.classList.remove("hidden");
        }
      }

      document.getElementById("set-mcp-profile").value = settings.mcp.profile || "standard";
      document.getElementById("set-mcp-root-strategy").value = settings.mcp.root_strategy || "auto";
      document.getElementById("set-mcp-compact").value = settings.mcp.compact || "auto";
      const mods = settings.mcp.modules || {};
      document.getElementById("set-mod-graph").checked = mods.graph !== false;
      document.getElementById("set-mod-docs").checked = mods.docs !== false;
      document.getElementById("set-mod-review").checked = mods.review !== false;
      document.getElementById("set-mod-worktree").checked = mods.worktree !== false;
      document.getElementById("set-mod-personas").checked = mods.personas !== false;
      document.getElementById("set-mod-skills").checked = mods.skills !== false;

      state.mcpIncludeTools = new Set(settings.mcp.include_tools || []);
      state.mcpExcludeTools = new Set(settings.mcp.exclude_tools || []);

      document.getElementById("set-iso-mode").value = settings.isolation.mode || "inplace";
      document.getElementById("set-iso-max-parallel").value = String(settings.isolation.max_parallel ?? 2);
      document.getElementById("set-iso-max-worktrees").value = String(settings.isolation.max_worktrees ?? 2);
      document.getElementById("set-iso-epic-branch").checked = settings.isolation.epic_branch !== false;

      document.getElementById("set-approval-mode").value = settings.approval.mode || "terminal";
      renderToolPicker();
      invalidateSettingsPreview();
    }

    function renderSettingsView() {
      const data = state.settingsData;
      if (!data) return;
      const h = data.health || {};
      const badge = document.getElementById("nav-health-badge");
      if (badge) {
        badge.textContent = h.status === "ok" ? "OK" : h.status === "warn" ? "WARN" : "ERR";
        badge.className = "badge " + (h.status === "ok" ? "ready" : h.status === "warn" ? "stale" : "blocked");
      }

      const cards = [
        { label: "Status Health", value: String(h.status || "-").toUpperCase() },
        { label: "config.yaml", value: h.config_exists ? (h.config_valid ? "Valid" : "Invalid") : "Belum ada" },
        { label: "Schema Version", value: "v" + String(h.schema_version ?? "-") + " / v" + String(h.supported_schema_version ?? "-") },
        { label: "SQLite State", value: h.state_db_exists ? "Siap" : "Belum ada" },
        { label: "Platforms", value: (h.platforms || []).join(", ") || "-" }
      ];
      document.getElementById("settings-health-summary").innerHTML = cards.map((c) =>
        '<div class="kpi-card"><div class="kpi-value" style="font-size:15px;">' + esc(c.value) + '</div><div class="kpi-label">' + esc(c.label) + '</div></div>'
      ).join("");

      const hintsEl = document.getElementById("settings-health-hints");
      const hints = h.hints || [];
      if (hints.length === 0) {
        hintsEl.innerHTML = '<div class="alert-box ok">✓ Semua pemeriksaan konfigurasi &amp; state sehat.</div>';
      } else {
        const cls = h.status === "error" ? "error" : "warn";
        hintsEl.innerHTML =
          '<div class="alert-box ' + cls + '"><strong>Saran Perbaikan:</strong><ul class="hint-list">' +
          hints.map((msg) => '<li>' + esc(msg) + '</li>').join("") +
          '</ul></div>';
      }

      const presetsEl = document.getElementById("settings-presets");
      const presets = data.presets || [];
      presetsEl.innerHTML = presets.map((p) =>
        '<article class="item-card">' +
          '<div class="section-head" style="margin-bottom:2px;">' +
            '<h3 class="item-title">' + esc(p.label) + '</h3>' +
            (p.recommended ? '<span class="badge ready">Pemula</span>' : '') +
          '</div>' +
          '<div class="muted">' + esc(p.description) + '</div>' +
          '<div class="meta">' +
            '<span class="badge">isolation=' + esc(p.isolation.mode) + '</span>' +
            '<span class="badge">mcp=' + esc(p.mcp.profile) + '</span>' +
            (p.work_style ? '<span class="badge">style=' + esc(p.work_style) + '</span>' : '') +
            '<span class="badge">seed=' + esc(p.persona_seed) + '</span>' +
          '</div>' +
          '<div class="approval-actions">' +
            '<button type="button" data-apply-preset="' + esc(p.id) + '">Gunakan Preset Ini</button>' +
          '</div>' +
        '</article>'
      ).join("");
    }

    async function loadSettings() {
      try {
        const res = await fetch("/api/settings");
        if (!res.ok) throw new Error("HTTP " + res.status);
        state.settingsData = await res.json();
        renderSettingsView();
        populateSettingsForm(state.settingsData.settings);
      } catch {
        showFeedback("error", "✕ Gagal memuat pengaturan & status health.");
      }
    }

    async function runSettingsPreview() {
      const errBox = document.getElementById("settings-errors");
      const warnBox = document.getElementById("settings-warnings");
      const prevBox = document.getElementById("settings-preview-box");
      errBox.classList.add("hidden");
      warnBox.classList.add("hidden");
      prevBox.classList.add("hidden");
      invalidateSettingsPreview();

      try {
        const res = await fetch("/api/settings/preview", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Catenext-Token": BOOT.csrfToken || ""
          },
          body: JSON.stringify(readSettingsFormPayload())
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.valid) {
          const errs = data.errors || [{ path: "(config)", hint: (data.error && data.error.message) || "Konfigurasi tidak valid." }];
          errBox.innerHTML = '<strong>Konfigurasi tidak valid:</strong><ul class="hint-list">' +
            errs.map((e) => '<li><code>' + esc(e.path) + '</code>: ' + esc(e.hint || e.message) + '</li>').join("") +
            '</ul>';
          errBox.classList.remove("hidden");
          return;
        }
        if (data.warnings && data.warnings.length > 0) {
          warnBox.innerHTML = '<strong>Catatan:</strong><ul class="hint-list">' +
            data.warnings.map((w) => '<li>' + esc(w) + '</li>').join("") +
            '</ul>';
          warnBox.classList.remove("hidden");
        }
        document.getElementById("settings-preview-diff").textContent = data.diff || "";
        document.getElementById("settings-preview-status").textContent = data.changed ? "Valid · Ada perubahan" : "Valid · Tidak ada perubahan";
        prevBox.classList.remove("hidden");
        state.settingsPreviewOk = true;
        document.getElementById("settings-save-btn").disabled = false;
      } catch {
        showFeedback("error", "✕ Gagal memvalidasi pratinjau pengaturan.");
      }
    }

    async function saveSettings() {
      if (!state.settingsPreviewOk) {
        showFeedback("warn", "⚠ Klik Pratinjau Perubahan terlebih dahulu sebelum menyimpan.");
        return;
      }
      try {
        const res = await fetch("/api/settings/save", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Catenext-Token": BOOT.csrfToken || ""
          },
          body: JSON.stringify(readSettingsFormPayload())
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const msg = (data.error && data.error.message) || "Gagal menyimpan pengaturan.";
          showFeedback("error", "✕ " + msg);
          return;
        }
        state.settingsData = data;
        renderSettingsView();
        populateSettingsForm(data.settings);
        showFeedback("ok", "✓ Pengaturan berhasil disimpan ke .catenext/config.yaml.");
        await fetchBoardOnce().catch(() => {});
      } catch {
        showFeedback("error", "✕ Kesalahan jaringan saat menyimpan .catenext/config.yaml.");
      }
    }

    function renderAll() {
      renderFiltersAndCounts();
      renderOverview();
      renderBoard();
      renderApprovalsView();
      renderDocumentsView();
      renderArchiveView();
      renderTeamView();
      renderLogsView();
    }

    function setupLightDismiss(dialog) {
      if ("closedBy" in HTMLDialogElement.prototype) {
        dialog.closedBy = "any";
        return;
      }
      const outside = (e) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let pressedOutside = false;
      dialog.addEventListener("pointerdown", (e) => { pressedOutside = outside(e); });
      dialog.addEventListener("pointerup", (e) => { if (pressedOutside && outside(e)) dialog.close(); });
    }

    async function submitDecision(decision, taskId, ifSnapshot, action, feedback) {
      if (state.mutating) return;
      state.mutating = true;
      const endpoint = "/api/tasks/" + encodeURIComponent(taskId) + "/" + decision;
      const payload = decision === "revise"
        ? { if_snapshot: ifSnapshot, action: action || "approve", feedback: feedback }
        : { if_snapshot: ifSnapshot, action: action };

      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Catenext-Token": BOOT.csrfToken || ""
          },
          body: JSON.stringify(payload)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const code = data && data.error && data.error.code;
          const msg = (data && data.error && data.error.message) || data.message || ("HTTP " + res.status);
          if (res.status === 409 && code === "snapshot_changed") {
            showFeedback("warn", "⚠ Snapshot berubah (409 snapshot_changed): state task sudah diperbarui oleh proses lain. Board dimuat ulang — tinjau ulang sebelum menyetujui.");
            await fetchBoardOnce().catch(() => {});
            if (state.activeTaskDetailId === taskId && document.getElementById("detail-modal").open) {
              await openTaskDetail(taskId);
            }
            return;
          }
          showFeedback("error", "✕ Gagal: " + msg);
          return;
        }

        const detailDialog = document.getElementById("detail-modal");
        const reviseDialog = document.getElementById("revise-modal");
        if (reviseDialog.open) reviseDialog.close();
        if (detailDialog.open) detailDialog.close();

        showFeedback("ok", decision === "approve"
          ? "✓ Task " + shortId(taskId) + " berhasil disetujui."
          : "✓ Task " + shortId(taskId) + " dikembalikan ke TODO dengan catatan revisi.");
        await fetchBoardOnce().catch(() => {});
      } catch {
        showFeedback("error", "✕ Terjadi kesalahan jaringan saat mengirim keputusan.");
      } finally {
        state.mutating = false;
      }
    }

    function openReviseModal(taskId, ifSnapshot, title) {
      state.pendingRevise = { taskId, ifSnapshot, title };
      document.getElementById("revise-subtitle").textContent = title + " (" + shortId(taskId) + ")";
      document.getElementById("revise-feedback").value = "";
      document.getElementById("revise-error").textContent = "";
      const dialog = document.getElementById("revise-modal");
      if (!dialog.open) dialog.showModal();
    }

    async function openTaskDetail(taskId) {
      state.activeTaskDetailId = taskId;
      const dialog = document.getElementById("detail-modal");
      const body = document.getElementById("detail-body");
      document.getElementById("detail-title").textContent = "Memuat Task...";
      document.getElementById("detail-id").textContent = taskId;
      document.getElementById("detail-status").innerHTML = "";
      body.innerHTML = '<div class="muted">Memuat detail task...</div>';
      if (!dialog.open) dialog.showModal();

      try {
        const res = await fetch("/api/tasks/" + encodeURIComponent(taskId));
        if (!res.ok) { body.innerHTML = '<div class="muted">Task tidak ditemukan.</div>'; return; }
        const data = await res.json();
        const t = data.task;
        document.getElementById("detail-title").textContent = t.title;
        document.getElementById("detail-id").textContent = t.id + (t.epic_title ? " · Epic: " + t.epic_title : "");
        document.getElementById("detail-status").innerHTML =
          statusBadge(t.status) +
          (t.persona ? '<span class="badge">@' + esc(t.persona) + '</span>' : '') +
          (t.role ? '<span class="badge">' + esc(t.role) + '</span>' : '') +
          (t.target_repo ? '<span class="badge">' + esc(t.target_repo) + '</span>' : '');

        const parts = [];
        if ((t.status === "DRAFT" || t.status === "NEEDS_REVIEW") && t.approval_snapshot) {
          const transition = t.status === "DRAFT" ? "DRAFT → TODO" : "NEEDS_REVIEW → DONE";
          const reviseBtn = t.status === "NEEDS_REVIEW"
            ? '<button type="button" class="btn-revise" data-revise-task="' + esc(t.id) + '" data-snapshot="' + esc(t.approval_snapshot) + '" data-title="' + esc(t.title) + '">Revise</button>'
            : "";
          parts.push(
            '<div class="approvals-note">' +
              '<span>Menunggu persetujuan manusia (<strong>' + esc(transition) + '</strong>). Bisa diputuskan di sini atau via chat <strong>1 / 2 / 3</strong> &amp; CLI.</span>' +
              '<div class="approval-actions">' +
                '<button type="button" class="btn-approve" data-approve-task="' + esc(t.id) + '" data-snapshot="' + esc(t.approval_snapshot) + '" data-action="' + esc(t.approval_action || "") + '">Approve</button>' +
                reviseBtn +
              '</div>' +
            '</div>'
          );
        }

        parts.push('<div class="detail-section"><h3>Instruksi</h3><pre>' + esc(t.instruction) + '</pre></div>');
        if (t.scope_files && t.scope_files.length) parts.push('<div class="detail-section"><h3>Scope Files</h3><pre>' + esc(t.scope_files.join("\\n")) + '</pre></div>');
        if (t.doc_refs && t.doc_refs.length) parts.push('<div class="detail-section"><h3>Doc Refs</h3><pre>' + esc(t.doc_refs.join("\\n")) + '</pre></div>');
        if (t.verify_command) parts.push('<div class="detail-section"><h3>Verify Command</h3><pre>' + esc(t.verify_command) + '</pre></div>');
        if (t.dependencies && t.dependencies.length) parts.push('<div class="detail-section"><h3>Dependencies</h3><pre>' + esc(t.dependencies.join("\\n")) + '</pre></div>');
        if (t.blocker) parts.push('<div class="detail-section"><h3>Blocker (' + esc(t.blocker.category) + ')</h3><pre>' + esc(t.blocker.reason) + '</pre></div>');
        if (t.lease || t.branch || t.integrated_commit) {
          const info = [
            t.branch ? "Branch: " + t.branch.name + " (" + t.branch.repo + ")" : null,
            t.lease && t.lease.worktree_path ? "Worktree: " + t.lease.worktree_path : null,
            t.lease ? "Lease expires: " + fmtTime(t.lease.expires_at) : null,
            t.integrated_commit ? "Integrated: " + t.integrated_commit.branch + " @ " + t.integrated_commit.sha : null
          ].filter(Boolean).join("\\n");
          parts.push('<div class="detail-section"><h3>Worktree, Branch &amp; Lease</h3><pre>' + esc(info) + '</pre></div>');
        }
        if (t.handoff) parts.push('<div class="detail-section"><h3>Handoff</h3><pre>' + esc(JSON.stringify(t.handoff, null, 2)) + '</pre></div>');

        const evRows = (data.events || []).map((ev) =>
          '<tr><td class="mono">' + esc(fmtTime(ev.created_at)) + '</td><td>' + esc(ev.event) + '</td><td>' + esc(ev.actor) + '</td><td>' + esc(ev.note || "-") + '</td></tr>'
        ).join("");
        parts.push('<div class="detail-section"><h3>Riwayat Event Task</h3>' + (evRows ? '<table><thead><tr><th>Waktu</th><th>Event</th><th>Actor</th><th>Catatan</th></tr></thead><tbody>' + evRows + '</tbody></table>' : '<div class="muted">Belum ada event.</div>') + '</div>');
        body.innerHTML = parts.join("");
      } catch {
        body.innerHTML = '<div class="muted">Gagal memuat detail task.</div>';
      }
    }

    async function fetchBoardOnce() {
      const params = new URLSearchParams();
      if (state.epic) params.set("epic", state.epic);
      if (state.includeArchived) params.set("includeArchived", "true");
      const qs = params.toString() ? "?" + params.toString() : "";
      const res = await fetch("/api/board" + qs);
      if (!res.ok) throw new Error("HTTP " + res.status);
      state.snapshot = await res.json();
      renderAll();
    }

    function stopStream() {
      if (state.source) { state.source.close(); state.source = null; }
      if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
    }

    function startPollingFallback() {
      stopStream();
      setConn("●", "Polling", "live");
      fetchBoardOnce().catch(() => setConn("✕", "Terputus", "paused"));
      state.pollTimer = setInterval(() => {
        if (!state.paused) fetchBoardOnce().catch(() => setConn("✕", "Terputus", "paused"));
      }, BOOT.intervalMs || 2000);
    }

    function connectStream() {
      stopStream();
      if (state.paused) { setConn("⏸", "Dijeda", "paused"); return; }
      if (typeof EventSource === "undefined" || state.includeArchived) { startPollingFallback(); return; }
      const qs = state.epic ? "?epic=" + encodeURIComponent(state.epic) : "";
      const es = new EventSource("/api/stream" + qs);
      state.source = es;
      es.addEventListener("snapshot", (ev) => {
        try {
          state.snapshot = JSON.parse(ev.data);
          setConn("●", "Live (SSE)", "live");
          renderAll();
        } catch {}
      });
      es.onerror = () => { if (!state.paused) setConn("↻", "Menyambung ulang...", "paused"); };
    }

    const detailModal = document.getElementById("detail-modal");
    const reviseModal = document.getElementById("revise-modal");
    setupLightDismiss(detailModal);
    setupLightDismiss(reviseModal);

    document.getElementById("detail-close").addEventListener("click", () => detailModal.close());
    document.getElementById("revise-close").addEventListener("click", () => reviseModal.close());
    document.getElementById("revise-cancel").addEventListener("click", () => reviseModal.close());
    document.getElementById("live-feedback-close").addEventListener("click", hideFeedback);

    document.getElementById("revise-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const pending = state.pendingRevise;
      if (!pending) return;
      const feedback = document.getElementById("revise-feedback").value.trim();
      if (feedback.length < 5) {
        document.getElementById("revise-error").textContent = "Feedback revisi minimal 5 karakter.";
        return;
      }
      document.getElementById("revise-error").textContent = "";
      await submitDecision("revise", pending.taskId, pending.ifSnapshot, "approve", feedback);
    });

    document.getElementById("epic-filter").addEventListener("change", (e) => {
      state.epic = e.target.value;
      fetchBoardOnce().catch(() => {});
      connectStream();
    });
    document.getElementById("persona-filter").addEventListener("change", (e) => {
      state.persona = e.target.value;
      renderFiltersAndCounts();
      renderBoard();
    });
    document.getElementById("search-input").addEventListener("input", (e) => {
      state.search = e.target.value;
      renderFiltersAndCounts();
      renderBoard();
      renderLogsView();
    });
    document.getElementById("doc-kind-filter").addEventListener("change", (e) => {
      state.docKind = e.target.value;
      renderDocumentsView();
    });
    document.getElementById("doc-search-input").addEventListener("input", (e) => {
      state.docSearch = e.target.value;
      renderDocumentsView();
    });
    document.getElementById("archive-tab-epics").addEventListener("click", () => {
      state.archiveTab = "epics";
      renderArchiveView();
    });
    document.getElementById("archive-tab-docs").addEventListener("click", () => {
      state.archiveTab = "docs";
      renderArchiveView();
    });
    document.getElementById("log-actor-filter").addEventListener("input", (e) => {
      state.logActor = e.target.value;
      renderLogsView();
    });
    document.getElementById("log-event-filter").addEventListener("input", (e) => {
      state.logEvent = e.target.value;
      renderLogsView();
    });
    document.getElementById("toggle-terminal").addEventListener("change", (e) => {
      state.showTerminal = e.target.checked;
      renderBoard();
    });
    document.getElementById("toggle-archived").addEventListener("change", (e) => {
      state.includeArchived = e.target.checked;
      fetchBoardOnce().catch(() => {});
      connectStream();
    });
    document.getElementById("pause-btn").addEventListener("click", (e) => {
      state.paused = !state.paused;
      e.target.textContent = state.paused ? "Lanjut Live" : "Jeda Live";
      connectStream();
    });
    document.getElementById("refresh-btn").addEventListener("click", () => {
      fetchBoardOnce().catch(() => {});
      if (state.activeMenu === "settings") void loadSettings();
    });
    document.getElementById("settings-refresh-btn").addEventListener("click", () => {
      void loadSettings();
    });
    document.getElementById("settings-preview-btn").addEventListener("click", () => {
      void runSettingsPreview();
    });
    document.getElementById("settings-save-btn").addEventListener("click", () => {
      void saveSettings();
    });
    document.getElementById("settings-form").addEventListener("input", invalidateSettingsPreview);
    document.getElementById("settings-form").addEventListener("change", invalidateSettingsPreview);
    document.getElementById("set-mcp-profile").addEventListener("change", renderToolPicker);
    for (const modId of ["set-mod-graph", "set-mod-docs", "set-mod-review", "set-mod-worktree", "set-mod-personas", "set-mod-skills"]) {
      document.getElementById(modId).addEventListener("change", renderToolPicker);
    }
    document.getElementById("mcp-tool-search").addEventListener("input", (e) => {
      state.toolSearch = e.target.value;
      renderToolPicker();
    });
    document.getElementById("mcp-tool-module-filter").addEventListener("change", (e) => {
      state.toolModuleFilter = e.target.value;
      renderToolPicker();
    });
    document.getElementById("mcp-tool-state-filter").addEventListener("change", (e) => {
      state.toolStateFilter = e.target.value;
      renderToolPicker();
    });
    document.getElementById("mcp-tool-reset-btn").addEventListener("click", () => {
      state.mcpIncludeTools.clear();
      state.mcpExcludeTools.clear();
      invalidateSettingsPreview();
      renderToolPicker();
    });

    document.addEventListener("click", (e) => {
      const toggleToolBtn = e.target.closest("[data-toggle-tool]");
      if (toggleToolBtn) {
        const toolName = toggleToolBtn.getAttribute("data-toggle-tool");
        if (toolName) toggleMcpTool(toolName);
        return;
      }

      const presetBtn = e.target.closest("[data-apply-preset]");
      if (presetBtn && state.settingsData && state.settingsData.presets) {
        const pid = presetBtn.getAttribute("data-apply-preset");
        const found = state.settingsData.presets.find((p) => p.id === pid);
        if (found) {
          const curWs = state.settingsData.settings.work_style || { value: null, available: false };
          populateSettingsForm({
            work_style: {
              value: found.work_style || curWs.value || "balanced",
              available: Boolean(curWs.available)
            },
            mcp: {
              profile: found.mcp.profile,
              root_strategy: found.mcp.root_strategy,
              compact: found.mcp.compact,
              modules: {},
              include_tools: [],
              exclude_tools: []
            },
            isolation: found.isolation,
            approval: found.approval
          });
          showFeedback("ok", "✓ Preset " + found.label + " dimuat ke form. Klik Pratinjau Perubahan untuk melihat diff sebelum menyimpan.");
        }
        return;
      }

      const navBtn = e.target.closest("[data-nav]");
      if (navBtn) {
        switchMenu(navBtn.getAttribute("data-nav"));
        return;
      }

      const epicBoardBtn = e.target.closest("[data-open-epic-board]");
      if (epicBoardBtn) {
        state.epic = epicBoardBtn.getAttribute("data-open-epic-board") || "";
        document.getElementById("epic-filter").value = state.epic;
        switchMenu("board");
        fetchBoardOnce().catch(() => {});
        connectStream();
        return;
      }

      const docBtn = e.target.closest("[data-doc-slug]");
      if (docBtn) {
        const slug = docBtn.getAttribute("data-doc-slug");
        const target = docBtn.getAttribute("data-doc-target") || "main";
        if (slug) void loadDocumentDetail(slug, target);
        return;
      }

      const approveBtn = e.target.closest("[data-approve-task]");
      if (approveBtn) {
        const taskId = approveBtn.getAttribute("data-approve-task");
        const snapshot = approveBtn.getAttribute("data-snapshot");
        const action = approveBtn.getAttribute("data-action");
        if (taskId && snapshot) void submitDecision("approve", taskId, snapshot, action);
        return;
      }

      const reviseBtn = e.target.closest("[data-revise-task]");
      if (reviseBtn) {
        const taskId = reviseBtn.getAttribute("data-revise-task");
        const snapshot = reviseBtn.getAttribute("data-snapshot");
        const title = reviseBtn.getAttribute("data-title") || "";
        if (taskId && snapshot) openReviseModal(taskId, snapshot, title);
        return;
      }

      const personaBtn = e.target.closest("[data-filter-persona]");
      if (personaBtn) {
        state.persona = personaBtn.getAttribute("data-filter-persona") || "";
        document.getElementById("persona-filter").value = state.persona;
        switchMenu("board");
        renderFiltersAndCounts();
        renderBoard();
        return;
      }

      const taskBtn = e.target.closest("[data-task-id]");
      if (taskBtn) {
        const taskId = taskBtn.getAttribute("data-task-id");
        if (taskId) void openTaskDetail(taskId);
      }
    });

    fetchBoardOnce().catch(() => {});
    connectStream();
  </script>
</body>
</html>`;
}
