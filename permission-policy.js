export const PERMISSION_MODES = ["full", "ask", "conversation"];

const DANGEROUS_PATTERNS = [
  { label: "rm -rf / recursive delete", regex: /\brm\s+-[a-zA-Z]*[rf][a-zA-Z]*\b|\brm\s+--recursive\b/i },
  { label: "sudo / privilege escalation", regex: /\bsudo\b|\bsu\s+-/i },
  { label: "disk / filesystem format (mkfs/dd/fdisk)", regex: /\b(mkfs|fdisk|parted)\b|\bdd\s+if=/i },
  { label: "system power (shutdown/reboot/halt)", regex: /\b(shutdown|reboot|halt|poweroff)\b/i },
  { label: "unsafe permissions (chmod 777 / chown -R)", regex: /\bchmod\s+777\b|\bchown\s+-R\b/i },
  { label: "destructive git (push --force / reset --hard / clean -fd)", regex: /\bgit\s+(push\s+.*--force|push\s+-f\b|reset\s+--hard|clean\s+-[a-zA-Z]*f)/i },
  { label: "piped remote script (curl/wget | sh)", regex: /\b(curl|wget)\b[^|\n]*\|\s*(sh|bash|zsh)\b/i },
  { label: "process kill (kill -9 / pkill / killall)", regex: /\b(kill\s+-9|pkill|killall)\b/i },
  { label: "raw device write (> /dev/)", regex: />\s*\/dev\/(sd|nvme|hd|loop)/i },
];

/**
 * Normalizes a permission mode string to one of: "full", "ask", "conversation".
 */
export function normalizePermissionMode(mode) {
  const raw = String(mode || "ask").trim().toLowerCase();
  if (raw === "full" || raw === "full-control" || raw === "full_control") return "full";
  if (raw === "conversation" || raw === "session" || raw === "allow-conversation") return "conversation";
  return "ask";
}

/**
 * Detects whether a prompt/command references an advanced or potentially destructive command.
 */
export function detectDangerousCommand(text) {
  const input = String(text || "");
  for (const pattern of DANGEROUS_PATTERNS) {
    if (pattern.regex.test(input)) {
      return { dangerous: true, matched: pattern.label };
    }
  }
  return { dangerous: false, matched: null };
}

/**
 * Evaluates whether a prompt can run with auto-approved tools or must ask the user first.
 */
export function evaluatePermission({ mode = "ask", conversationAllowed = false, prompt = "" }) {
  const normalized = normalizePermissionMode(mode);
  const danger = detectDangerousCommand(prompt);

  if (danger.dangerous) {
    return {
      action: "ask_dangerous",
      autoApprove: false,
      matched: danger.matched,
    };
  }

  if (normalized === "full") {
    return { action: "allow", autoApprove: true, matched: null };
  }

  if (normalized === "conversation" || conversationAllowed) {
    return { action: "allow", autoApprove: true, matched: null };
  }

  return { action: "ask", autoApprove: false, matched: null };
}
