/** Error codes of GBrain Connect (`gbrain services`, src/service-connect/). Spread into `CODES` in error-registry.ts. */
import type { CodeEntry } from './error-registry.ts';

export const SERVICE_CODES = {
  service_address_refused: { class: 'caller', actor: 'user', summary: "GBrain Connect did not contact a service because its address, or one its sign-in server gave, is private, on this computer or not HTTPS. Nothing was sent." },
  service_app_refused: { class: 'caller', actor: 'user', summary: "The service refused to register GBrain as an app for this return address, so no login was started. Nothing was saved." },
  service_brain_unclear: { class: 'caller', exit: 2, actor: 'user', summary: "gbrain services needs to know which brain a rule or an agent belongs to: this computer has several, or the named one isn't registered." },
  service_grants_invalid: { class: 'caller', actor: 'user', summary: "The service rules file (~/.gbrain/services.json) is malformed or not private, so no agent may use any service until it is corrected." },
  service_login_expired: { class: 'caller', actor: 'user', summary: "The service no longer accepts the saved login or key. The owner has to log in again or replace the key." },
  service_login_failed: { class: 'caller', actor: 'user', summary: "A login to a service did not complete, and nothing was saved." },
  service_login_not_enabled: { class: 'caller', actor: 'user', summary: "This version of GBrain can't connect to services with a login or a key yet. Nothing was saved." },
  service_login_other_address: { class: 'caller', actor: 'user', summary: "The saved login was made for a different address than the service has now, so it was not sent there." },
  service_not_connected: { class: 'caller', actor: 'user', summary: "No login or key is saved for the service and account the owner's rule names." },
  service_not_granted: { class: 'caller', actor: 'user', summary: "The owner has no rule that lets this agent use this tool of this service." },
  service_refused: { class: 'caller', summary: "The connected service refused the call, usually because of its arguments." },
  service_result_unknown: { class: 'server', retryable: false, summary: "A call reached the connected service, but its answer was lost. GBrain sent it once and did not repeat it." },
  service_tool_not_read_only: { class: 'caller', actor: 'user', summary: "The tool can change data in the service, and the owner's rule doesn't name it as one that may." },
  service_tool_unknown: { class: 'caller', summary: "The connected service has no tool with this name." },
  service_unavailable: { class: 'retryable', summary: "The connected service or its sign-in server did not answer, so the call was not sent." },
  service_write_in_progress: { class: 'retryable', summary: "This or another agent is making a change with the same tool on the same account right now. They go one at a time, so this one was not sent." },
  service_write_not_recorded: { class: 'caller', actor: 'user', summary: "The note that keeps a change from being sent twice (~/.gbrain/service-writes/) couldn't be saved, so no change was sent. Reading still works." },
  service_write_unconfirmed: { class: 'caller', actor: 'user', summary: "The answer to an earlier change with this tool was lost, so no agent may use the tool until the owner has checked the service and run gbrain services clear-write." },
} as const satisfies Record<string, CodeEntry>;
