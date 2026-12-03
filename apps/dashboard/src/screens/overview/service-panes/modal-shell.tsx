// Shared modal primitives for service panes. Re-exported from the worker-config
// modal module so every service pane's inner modals look and behave identically
// to the worker inspector's (scrim, dialog, Esc, busy/notice, destructive confirm).
export { ConfirmDialog, KebabMenu, FormDialog, ModalAlert } from "../worker-config-modals.tsx";