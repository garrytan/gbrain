defmodule GBrainWeb.Workspace.TimelineChangeSetLive do
  @moduledoc """
  LiveComponent renderer for `:change_set` events — the inline card that
  lets an operator confirm, reject, or revert a Garry's List edit the
  brain proposed.

  The brain can only PROPOSE (over its MCP connection to GL). It can
  never apply: apply is not an MCP tool. The only thing that writes is
  an operator clicking Confirm here, which calls GL's Bearer-authed
  apply endpoint server-side. The AI cannot reach that path.

  GL is the source of truth. The card fetches live status, op preview,
  and severity from `GET /api/change_sets/:id` — it never infers state
  from the brain's prose (the stale/phantom-card bug).

  Gates, all enforced by GL and re-checked here:
    * destructive (any delete) or large (> N ops) → type-to-confirm,
      the operator must type the exact word; checked server-side here
      AND at GL, never client-trusted.
    * blast radius is shown before the button, not after.
    * the GL write token lives only in mothership config, redacted
      from every error path (see GBrain.Garryslist).

  Images: an operator attaches an image to a chat message (see the
  composer in HarnessChatLive); the brain references that URL when it
  proposes a logo/photo change. There is no per-card upload.
  """

  use GBrainWeb, :live_component

  alias GBrain.Garryslist

  @impl true
  def update(assigns, socket) do
    socket = assign(socket, assigns)

    socket =
      if Map.has_key?(socket.assigns, :meta) do
        socket
      else
        socket
        |> assign(:meta, fetch_meta(assigns.event))
        |> assign(:flash_error, nil)
      end

    {:ok, socket}
  end

  @impl true
  def render(assigns) do
    ~H"""
    <li class="flex items-start gap-3" id={"event-#{@event.id}"}>
      <span class="flex-1 h-px mt-3 bg-base-content/10"></span>

      <div class="max-w-[85%] w-full px-2 text-xs text-base-content/70">
        <%= case @meta["status"] do %>
          <% "applied" -> %>
            <.applied_card meta={@meta} myself={@myself} />
          <% s when s in ["reverted", "rejected"] -> %>
            <p class="text-center italic text-base-content/50">
              Change set #{@meta["change_set_id"]} was {s}.
            </p>
          <% _ -> %>
            <.proposed_card meta={@meta} myself={@myself} flash_error={@flash_error} />
        <% end %>
      </div>

      <span class="flex-1 h-px mt-3 bg-base-content/10"></span>
    </li>
    """
  end

  # ── Proposed: the Confirm/Cancel surface ───────────────────────────

  attr :meta, :map, required: true
  attr :myself, :any, required: true
  attr :flash_error, :string, default: nil

  defp proposed_card(assigns) do
    ~H"""
    <div class="rounded-lg border border-warning/40 bg-warning/5 p-3 text-left">
      <p class="font-medium text-warning-content/90">
        ⚠ Proposed change to Garry's List ({@meta["ops_count"]} ops) — nothing has been written yet.
      </p>

      <ul class="mt-2 space-y-0.5 font-mono text-[11px] text-base-content/75">
        <li :for={line <- detail_or_preview(@meta)} class="break-words">{line}</li>
      </ul>

      <p :if={@meta["consequence_lines"] not in [nil, []]} class="mt-2 text-error/90">
        <span :for={line <- @meta["consequence_lines"]} class="block break-words">{line}</span>
      </p>

      <p :if={@flash_error} class="mt-2 text-error">{@flash_error}</p>

      <%= if @meta["requires_elevated_confirm"] do %>
        <p class="mt-3 text-base-content/80">
          This change is <span class="font-medium">{elevated_why(@meta)}</span>
          and cannot be one-click applied. Type
          <span class="font-mono font-medium">{@meta["confirm_token"]}</span>
          to confirm.
        </p>
        <form phx-submit="gl_confirm" phx-target={@myself} class="mt-2 flex items-center gap-2">
          <input
            type="text"
            name="confirm"
            autocomplete="off"
            placeholder={"Type #{@meta["confirm_token"]}"}
            class="font-mono input input-xs input-bordered w-40"
          />
          <button
            type="submit"
            phx-disable-with="Applying…"
            class="btn btn-xs btn-primary"
          >
            Confirm &amp; apply
          </button>
          <button
            type="button"
            phx-click="gl_cancel"
            phx-target={@myself}
            class="btn btn-xs btn-ghost"
          >
            Cancel
          </button>
        </form>
      <% else %>
        <div class="mt-3 flex items-center gap-2">
          <button
            type="button"
            phx-click="gl_confirm"
            phx-target={@myself}
            phx-disable-with="Applying…"
            class="btn btn-xs btn-primary"
          >
            Confirm &amp; apply
          </button>
          <button
            type="button"
            phx-click="gl_cancel"
            phx-target={@myself}
            class="btn btn-xs btn-ghost"
          >
            Cancel
          </button>
        </div>
      <% end %>
    </div>
    """
  end

  # ── Applied: the Revert surface ────────────────────────────────────

  attr :meta, :map, required: true
  attr :myself, :any, required: true

  defp applied_card(assigns) do
    ~H"""
    <div class="rounded-lg border border-success/40 bg-success/10 p-3 text-left">
      <p class="text-sm font-semibold text-success">
        ✓ Applied to Garry's List — change set #{@meta["change_set_id"]} is live.{blast(@meta)}
      </p>
      <button
        type="button"
        phx-click="gl_revert"
        phx-target={@myself}
        phx-disable-with="Reverting…"
        data-confirm="Revert this change set on Garry's List?"
        class="btn btn-xs btn-ghost mt-2"
      >
        ↩ Revert
      </button>
    </div>
    """
  end

  # ── Events ─────────────────────────────────────────────────────────

  @impl true
  def handle_event("gl_confirm", params, socket) do
    meta = socket.assigns.meta
    typed = params |> Map.get("confirm", "") |> String.trim() |> String.upcase()

    cond do
      meta["requires_elevated_confirm"] && typed != meta["confirm_token"] ->
        {:noreply,
         assign(
           socket,
           :flash_error,
           "Type #{meta["confirm_token"]} exactly to confirm this #{elevated_why(meta)} change."
         )}

      true ->
        run(socket, fn id -> Garryslist.apply_change_set(id, nil) end)
    end
  end

  def handle_event("gl_cancel", _params, socket) do
    run(socket, fn id -> Garryslist.reject_change_set(id, nil) end)
  end

  def handle_event("gl_revert", _params, socket) do
    run(socket, fn id -> Garryslist.revert_change_set(id, nil) end)
  end

  # ── Helpers ────────────────────────────────────────────────────────

  # Run a GL write, then refetch live metadata so the card reflects the
  # new GL state (applied → Revert, etc.). On error, surface it inline.
  defp run(socket, fun) do
    case fun.(change_set_id(socket)) do
      {:ok, _body} ->
        {:noreply, assign(socket, meta: fetch_meta(socket.assigns.event), flash_error: nil)}

      {:error, msg} ->
        {:noreply, assign(socket, :flash_error, "Garry's List: #{msg}")}
    end
  end

  defp change_set_id(socket), do: socket.assigns.event.body.change_set_id

  defp fetch_meta(event) do
    case Garryslist.get_change_set(event.body.change_set_id) do
      {:ok, meta} when is_map(meta) ->
        meta

      {:error, _} ->
        # GL unreachable: render a safe proposed card from the cached
        # summary. The worst case is the operator retries and GL
        # re-validates on the action.
        %{
          "status" => "proposed",
          "change_set_id" => event.body.change_set_id,
          "requires_elevated_confirm" => false,
          "ops_count" => 0,
          "summary" => event.body.summary,
          "detail_lines" => [event.body.summary || "(Garry's List unreachable)"]
        }
    end
  end

  defp detail_or_preview(meta) do
    case meta["detail_lines"] do
      [_ | _] = lines -> lines
      _ -> meta["preview_lines"] || []
    end
  end

  defp elevated_why(%{"destructive" => true}), do: "destructive"
  defp elevated_why(_), do: "large"

  defp blast(%{"blast_radius" => n}) when is_integer(n) and n > 0, do: " #{n} rows touched."
  defp blast(_), do: ""
end
