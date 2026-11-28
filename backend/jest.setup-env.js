// EO-ABUSE-1b: existing hermetic specs fake `tx` without emailMessage.findMany, so
// the workspace send cap is off for them; workspace-send-cap specs set it explicitly.
process.env.EO_WORKSPACE_DAILY_SEND_CAP = '0';
