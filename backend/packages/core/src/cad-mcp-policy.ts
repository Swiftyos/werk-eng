import type {
  CadMcpApprovalPolicy,
  EngineeringMethod,
} from "@engbench/protocol";

const POLICIES = new Set<CadMcpApprovalPolicy>(["ask", "auto", "full", "yolo"]);

/** Only trusted agent runs can auto-approve direct CAD calls; wire input cannot grant policy. */
export function shouldAutoApproveCadMcp(
  method: EngineeringMethod,
  input: Record<string, unknown>,
  policy: CadMcpApprovalPolicy | undefined,
  trustedRun: boolean,
): boolean {
  const selected = policy ?? "ask";
  if (!POLICIES.has(selected)) {
    throw new TypeError("Unknown CAD MCP approval policy: " + String(selected));
  }
  if (method !== "eng_cad_mcp_call_tool" || !trustedRun || selected === "ask") {
    return false;
  }
  const toolName = input.tool_name;
  if (typeof toolName !== "string" || !toolName.trim()) return false;
  if (selected === "full" || selected === "yolo") return true;
  // Auto permits ordinary CAD commands but still asks before run_script code mode.
  return toolName !== "run_script";
}
