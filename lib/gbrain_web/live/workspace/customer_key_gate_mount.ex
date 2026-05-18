defmodule GBrainWeb.Workspace.CustomerKeyGateMount do
  @moduledoc """
  LiveView `on_mount` hook that hard-gates customer-key brains with no key
  on file. Any `/workspace/harnesses/:harness_id/*` route mounted in
  the `:workspace` live_session is intercepted here.

  The gate runs only when the route has a `harness_id` param. Routes
  without one pass through. The setup-key LiveView itself is also
  skipped — if it weren't, an unkeyed customer-key user landing there would
  loop on their own redirect.

  Platform-key brains (Explorer / Researcher / Savant) short-circuit
  in `Harnesses.needs_inference_key_setup?/1` and never see this
  redirect. The predicate is the single source of truth for "this
  brain is missing a key right now."

  Mount order matters: this expects `:current_user` already assigned,
  so it must come AFTER `LiveHelpers.assign_current_user` in the
  `live_session` declaration.
  """

  import Phoenix.LiveView, only: [push_navigate: 2]

  alias GBrain.Harnesses

  @setup_key_view GBrainWeb.Workspace.HarnessSetupKeyLive

  def on_mount(:enforce_customer_key_gate, params, _session, socket) do
    with %{"harness_id" => raw_id} <- params,
         {id, ""} <- Integer.parse(to_string(raw_id)),
         false <- socket.view == @setup_key_view,
         %_{} = harness <- Harnesses.get(id),
         true <- Harnesses.needs_inference_key_setup?(harness) do
      {:halt, push_navigate(socket, to: "/workspace/harnesses/#{id}/setup-key")}
    else
      _ -> {:cont, socket}
    end
  end
end
