defmodule GBrainWeb.Channels.HarnessControlChannel do
  @moduledoc """
  Phoenix Channel that routes harness-initiated wire messages to
  `GBrain.HarnessControl.*` capability modules. All authorization +
  state changes live in the capabilities; this module only
  translates the wire shape.

  Topic: `"harness_control:<harness_id>"`. The socket's `connect/3`
  already authenticated the harness; we verify the harness_id in the
  topic matches the authenticated one on join, then accept.

  Wire shape:

      → {"method": "approvals.request", "params": {prompt, expires_in, …}}
      ← {"result": {"action_id", "state"}}

      → {"method": "approvals.request_and_wait", "params": {…}}
      ← {"result": {"action_id", "state"}}    (blocks until resolution)

      ← {"event": "approval.resolved", "params": {action_id, state}}
        (mothership-initiated push when something the plugin cares
         about happens; future expansion)

  See `docs/harness-control.md` for the full picture.
  """

  use Phoenix.Channel

  alias GBrain.HarnessControl

  @impl true
  def join("harness_control:" <> id, _payload, socket) do
    case Integer.parse(id) do
      {harness_id, ""} when harness_id == socket.assigns.harness.id ->
        {:ok, socket}

      _ ->
        {:error, %{reason: "forbidden"}}
    end
  end

  # ── Approvals ───────────────────────────────────────────────────

  @impl true
  def handle_in("approvals.request", params, socket) do
    attrs = normalize_approval_params(params)

    socket.assigns.harness
    |> HarnessControl.Approvals.request(attrs, actor: :plugin)
    |> reply(socket, fn event ->
      %{action_id: event.body.action_id, state: event.body.state}
    end)
  end

  def handle_in("approvals.request_and_wait", params, socket) do
    attrs = normalize_approval_params(params)
    opts = [actor: :plugin]

    opts =
      case Map.get(params, "timeout_ms") do
        n when is_integer(n) and n > 0 -> Keyword.put(opts, :await_timeout_ms, n)
        _ -> opts
      end

    socket.assigns.harness
    |> HarnessControl.Approvals.request_and_wait(attrs, opts)
    |> reply(socket, fn %{event: event, state: state} ->
      %{action_id: event.body.action_id, state: state}
    end)
  end

  # ── Generic reply helpers ──────────────────────────────────────

  defp reply({:ok, value}, socket, format_fn) do
    {:reply, {:ok, format_fn.(value)}, socket}
  end

  defp reply({:error, :forbidden}, socket, _format_fn) do
    {:reply, {:error, %{code: "forbidden"}}, socket}
  end

  defp reply({:error, :timeout}, socket, _format_fn) do
    {:reply, {:error, %{code: "timeout"}}, socket}
  end

  defp reply({:error, %Ecto.Changeset{} = cs}, socket, _format_fn) do
    {:reply, {:error, %{code: "validation_error", errors: changeset_errors(cs)}}, socket}
  end

  defp reply({:error, reason}, socket, _format_fn) do
    {:reply, {:error, %{code: "unknown", detail: inspect(reason)}}, socket}
  end

  defp changeset_errors(%Ecto.Changeset{errors: errors}) do
    Map.new(errors, fn {field, {msg, _opts}} -> {field, msg} end)
  end

  # ── Parameter normalizers ──────────────────────────────────────

  defp normalize_approval_params(params) do
    %{
      action_id: Map.get(params, "action_id") || generate_action_id(),
      prompt: Map.get(params, "prompt"),
      expires_at: parse_expires(params)
    }
  end

  defp generate_action_id do
    "appr_" <> (:crypto.strong_rand_bytes(12) |> Base.url_encode64(padding: false))
  end

  defp parse_expires(%{"expires_at" => iso}) when is_binary(iso) do
    case DateTime.from_iso8601(iso) do
      {:ok, dt, _} -> dt
      _ -> nil
    end
  end

  defp parse_expires(%{"expires_in_seconds" => n}) when is_integer(n) and n > 0 do
    DateTime.add(DateTime.utc_now(), n, :second)
  end

  defp parse_expires(_), do: nil
end
