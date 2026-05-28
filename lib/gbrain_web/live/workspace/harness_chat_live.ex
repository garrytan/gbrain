defmodule GBrainWeb.Workspace.HarnessChatLive do
  @moduledoc """
  Brain chat — talk to a harness. The page IS the chat: full-height
  layout with a scrollable thread and a pinned composer.

  Live signal sources, in order of preference:

    1. **PubSub events** broadcast on the brain's topic — chat messages,
       status transitions, and provisioning step logs arrive in
       near-real-time.
    2. **2-second poll fallback** — re-reads the brain row so the page
       converges even when broadcasts miss (cluster boundaries, process
       crashes, etc.).

  Chat is **multi-player**: any org member viewing this brain sees
  every message in the same thread. User messages carry the sender's
  name; brain replies are attributed to the brain itself and rendered
  as markdown (the agent emits markdown for emphasis, lists, code).
  """

  use GBrainWeb, :live_view

  alias GBrain.{Credits, Harnesses, Plans, RateLimit, Timeline}
  alias GBrain.Harnesses.{Chats, Harness, Lifecycle}
  alias GBrain.Harnesses.Message
  alias GBrain.Timeline.Event, as: TimelineEvent
  alias GBrainWeb.Workspace.HarnessAccess
  import GBrainWeb.Workspace.HarnessSidebar.Components
  import GBrainWeb.HarnessComponents, only: [status_kind: 1, status_alert_class: 1]

  # Per-user chat send budget. The agent run behind every "send" calls
  # Anthropic; an unbounded user can rack up arbitrary spend. The limit
  # is per *user*, not per brain — a user with three brains shouldn't
  # get 3× budget. Tuned for human pace: ~one message per 3 seconds.
  @chat_send_limit 20
  @chat_send_window_seconds 60

  @poll_ms 2_000
  @max_log_lines 500

  # Mount loads the most-recent N events; the LiveView's ChatThread JS
  # hook pages older ones in on scroll. Keep this tight so first paint
  # is fast even on a 10k-message chat — pagination fills as needed.
  @initial_page_size 50
  @older_page_size 50

  @impl true
  def mount(%{"harness_id" => harness_id} = params, _session, socket) do
    user = socket.assigns[:current_user]

    case HarnessAccess.authorize(user, harness_id) do
      {:redirect, path, msg} ->
        {:ok, socket |> put_flash(:error, msg) |> redirect(to: path)}

      {:ok, harness, org} ->
        harness = Harnesses.with_runtime(harness)

        case resolve_chat(harness, params["chat_id"]) do
          {:redirect, target} ->
            {:ok, push_navigate(socket, to: target)}

          {:ok, chat} ->
            if connected?(socket) do
              :ok = Harnesses.subscribe(harness)
              :ok = subscribe_health(harness)
              schedule_poll()
            end

            messages = Harnesses.list_messages(chat, limit: @initial_page_size)
            events = load_events(harness, chat)

            {:ok,
             socket
             |> assign(:page_title, chat_title(chat, harness))
             |> assign(:user, user)
             |> assign(:harness, harness)
             |> assign(:chat, chat)
             |> assign(:chats, Chats.list(harness))
             |> assign(:org, org)
             |> assign(:status, Harnesses.derive_status(harness))
             |> assign(:agent_present?, agent_present?(harness))
             |> assign(:provision_job, Harnesses.last_provision_job(harness))
             |> assign(:chat_form, to_form(%{"content" => ""}, as: :chat))
             |> allow_upload(:chat_image,
               accept: ~w(.png .jpg .jpeg .webp .gif),
               max_entries: 4,
               max_file_size: 8_000_000
             )
             |> assign(:renaming?, false)
             |> assign(:rename_form, rename_form(chat))
             |> assign(:messages, messages)
             |> assign(:events, events)
             |> assign(:has_more_events?, has_more?(events, @initial_page_size))
             |> assign(:loading_older?, false)
             |> assign(:awaiting_reply?, Harnesses.thinking?(harness))
             |> assign(:log, persisted_log(harness))
             |> assign(:compute_health, nil)
             |> assign(:compute_health_at, nil)
             |> assign(:credit_state, compute_credit_state(harness, org))
             |> maybe_refresh_compute_health()}
        end
    end
  end

  # `/chats` (no id) → land on the default chat. `/chats/:id` → look up
  # that chat; if it doesn't exist (deleted in another tab), fall through
  # to the default.
  defp resolve_chat(harness, nil), do: {:ok, Chats.default(harness)}

  defp resolve_chat(harness, chat_id) do
    case Chats.get(harness, chat_id) do
      nil ->
        default = Chats.default(harness)
        {:redirect, "/workspace/harnesses/#{harness.id}/chats/#{default.id}"}

      chat ->
        {:ok, chat}
    end
  end

  defp chat_title(%{name: name}, _harness) when is_binary(name) and name != "", do: name
  defp chat_title(_chat, %{name: name}), do: name

  defp rename_form(chat), do: rename_form_with(chat.name)

  defp rename_form_with(name) do
    to_form(%{"name" => name || ""}, as: :chat)
  end

  # ── Event handlers ──────────────────────────────────────────────

  @impl true
  def handle_info(:poll, socket) do
    schedule_poll()

    case Harnesses.get(socket.assigns.harness.id) do
      nil ->
        {:noreply,
         socket
         |> put_flash(:error, "Agent was deleted.")
         |> redirect(to: ~p"/workspace")}

      harness ->
        harness = Harnesses.with_runtime(harness)

        {:noreply,
         socket
         |> assign(:harness, harness)
         |> assign(:status, Harnesses.derive_status(harness))
         |> assign(:provision_job, Harnesses.last_provision_job(harness))
         |> maybe_refresh_compute_health()}
    end
  end

  @impl true
  def handle_info({:health_change, derived}, socket) do
    # Phase 7.8: HealthMonitor broadcasts on harness_health:<id> when
    # the derived status flips. Composer is enabled iff status is
    # :healthy (the brain's gateway probed cleanly).
    harness = Harnesses.with_runtime(socket.assigns.harness)

    {:noreply,
     socket
     |> assign(:agent_present?, derived.status == :healthy)
     |> assign(:harness, harness)
     |> assign(:status, Harnesses.derive_status(harness))
     |> maybe_refresh_compute_health()}
  end

  @impl true
  def handle_info({:harness_event, :log, message}, socket) do
    {:noreply, append_log(socket, message)}
  end

  @impl true
  def handle_info({:harness_event, :status, _status}, socket) do
    # Lifecycle status changes refresh the brain row and re-derive
    # the user-facing pill from (machine.status, presence). We don't
    # blindly trust the broadcast value because it's only one of two
    # axes that go into derive_status/1.
    harness = Harnesses.with_runtime(socket.assigns.harness)

    {:noreply,
     socket
     |> assign(:harness, harness)
     |> assign(:status, Harnesses.derive_status(harness))
     |> maybe_refresh_compute_health()}
  end

  @impl true
  def handle_info({:harness_event, :pending, pending?}, socket) do
    {:noreply, assign(socket, :awaiting_reply?, pending?)}
  end

  @impl true
  def handle_info({:harness_event, :message, msg}, socket) do
    if msg.chat_id != socket.assigns.chat.id do
      # Cross-chat broadcast (multi-player on another thread). Refresh
      # the sidebar's last_active_at so it floats, but don't append
      # into this view's transcript.
      {:noreply, assign(socket, :chats, Chats.list(socket.assigns.harness))}
    else
      msg = ensure_user_loaded(msg)

      events =
        socket.assigns.events
        |> sync_events_for_message(socket.assigns.harness, socket.assigns.chat, msg)

      socket =
        socket
        |> update(:messages, fn msgs -> append_unique(msgs, msg) end)
        |> assign(:events, events)
        |> then(fn s ->
          if msg.role == :assistant, do: assign(s, :awaiting_reply?, false), else: s
        end)

      {:noreply, socket}
    end
  end

  @impl true
  def handle_info({:harness_event, :timeline_event, %TimelineEvent{} = event}, socket) do
    chat = socket.assigns.chat

    cond do
      event.thread_id != chat.openclaw_session_id ->
        # Belongs to a different chat; sidebar may want to refresh its
        # last-active sort, but this view's stream is untouched.
        {:noreply, assign(socket, :chats, Chats.list(socket.assigns.harness))}

      true ->
        # Broadcast hydrates :actor_user (see Events.broadcast_timeline_event);
        # body is already attached by Timeline.create_*. Fall through to
        # maybe_attach_body for any path that didn't.
        event = maybe_attach_body(event)

        socket =
          socket
          |> update(:events, fn evs -> append_unique_event(evs, event) end)
          |> then(fn s ->
            if event.event_type == :text_message and event.actor_kind == :agent,
              do: assign(s, :awaiting_reply?, false),
              else: s
          end)

        {:noreply, socket}
    end
  end

  @impl true
  def handle_info({:chat_renamed, chat_id}, socket) do
    if chat_id == socket.assigns.chat.id do
      chat = Chats.get(socket.assigns.harness, chat_id) || socket.assigns.chat

      {:noreply,
       socket
       |> assign(:chat, chat)
       |> assign(:chats, Chats.list(socket.assigns.harness))
       |> assign(:page_title, chat_title(chat, socket.assigns.harness))}
    else
      {:noreply, assign(socket, :chats, Chats.list(socket.assigns.harness))}
    end
  end

  @impl true
  def handle_event("rename_start", _params, socket) do
    {:noreply,
     socket
     |> assign(:renaming?, true)
     |> assign(:rename_form, rename_form(socket.assigns.chat))}
  end

  @impl true
  def handle_event("rename_cancel", _params, socket) do
    {:noreply,
     socket
     |> assign(:renaming?, false)
     |> assign(:rename_form, rename_form(socket.assigns.chat))}
  end

  @impl true
  def handle_event("rename_validate", %{"chat" => %{"name" => name}}, socket) do
    {:noreply, assign(socket, :rename_form, rename_form_with(name))}
  end

  @impl true
  def handle_event("rename_save", %{"chat" => %{"name" => name}}, socket) do
    case Chats.rename(socket.assigns.chat, name) do
      {:ok, chat} ->
        Phoenix.PubSub.broadcast(
          GBrain.PubSub,
          GBrain.Harnesses.Events.topic(chat.harness_id),
          {:chat_renamed, chat.id}
        )

        {:noreply,
         socket
         |> assign(:chat, chat)
         |> assign(:chats, Chats.list(socket.assigns.harness))
         |> assign(:page_title, chat_title(chat, socket.assigns.harness))
         |> assign(:renaming?, false)
         |> assign(:rename_form, rename_form(chat))}

      {:error, _cs} ->
        {:noreply, put_flash(socket, :error, "Couldn't rename the chat.")}
    end
  end

  @impl true
  def handle_event("recheck_compute", _params, socket) do
    # Operator clicked "Re-check" in the silent pane. Bust the 30s
    # cache and probe again. Useful right after a fix lands so the UI
    # shows the new state without waiting on the cache window.
    socket =
      socket
      |> assign(:compute_health_at, nil)
      |> maybe_refresh_compute_health()

    {:noreply, socket}
  end

  @impl true
  def handle_event("validate_compose", _params, socket), do: {:noreply, socket}

  # The thread's JS hook fires this when the user scrolls near the
  # visually-top edge (the oldest end). Reads the next page of older
  # events with `id < oldest_event_id` and prepends them to `@events`.
  # `@loading_older?` guards against multiple in-flight loads from a
  # burst of scroll events.
  def handle_event("load_older_messages", _params, socket) do
    cond do
      socket.assigns.loading_older? ->
        {:noreply, socket}

      not socket.assigns.has_more_events? ->
        {:noreply, socket}

      true ->
        case oldest_event_id(socket.assigns.events) do
          nil ->
            {:noreply, assign(socket, :has_more_events?, false)}

          before_id ->
            older =
              Timeline.list_for_display(socket.assigns.harness,
                thread: socket.assigns.chat.openclaw_session_id,
                limit: @older_page_size,
                before_id: before_id
              )

            {:noreply,
             socket
             |> assign(:events, older ++ socket.assigns.events)
             |> assign(:has_more_events?, has_more?(older, @older_page_size))
             |> assign(:loading_older?, false)}
        end
    end
  end

  def handle_event("cancel-chat-image", %{"ref" => ref}, socket) do
    {:noreply, cancel_upload(socket, :chat_image, ref)}
  end

  def handle_event("send", %{"chat" => %{"content" => content}}, socket) do
    user = socket.assigns.user

    case RateLimit.check(:chat_send, user.id, @chat_send_limit, @chat_send_window_seconds) do
      {:error, {:rate_limited, retry_after}} ->
        {:noreply,
         put_flash(
           socket,
           :error,
           "You're sending messages too fast. Try again in #{retry_after}s."
         )}

      :ok ->
        # Attached images are stored at GL up front. The augmented
        # version (typed text + per-URL hint paragraphs the brain reads)
        # goes to the agent; the user's chat bubble only shows what
        # they typed. `send_message/5`'s `:agent_content` opt is the
        # split between "what's stored" and "what the brain sees."
        agent_content = append_chat_images(socket, content)

        case Harnesses.send_message(
               socket.assigns.harness,
               socket.assigns.chat,
               user,
               content,
               agent_content: agent_content
             ) do
          {:ok, msg, event} ->
            chat = socket.assigns.chat
            _ = maybe_auto_title(chat, content)

            # Optimistic append on both data sources so the message
            # shows inline immediately without waiting on PubSub.
            # `event` is the just-created timeline event handed back
            # by Messages.send/4 — no follow-up DB lookup needed.
            events =
              case event do
                %TimelineEvent{} = ev ->
                  ev = GBrain.Repo.preload(ev, :actor_user)
                  append_unique_event(socket.assigns.events, ev)

                _ ->
                  socket.assigns.events
              end

            {:noreply,
             socket
             |> update(:messages, fn msgs -> append_unique(msgs, msg) end)
             |> assign(:events, events)
             |> assign(:chat_form, to_form(%{"content" => ""}, as: :chat))
             |> assign(:awaiting_reply?, true)}

          {:error, :empty} ->
            {:noreply, socket}

          {:error, :no_machine} ->
            {:noreply, put_flash(socket, :error, "Agent isn't running yet.")}

          {:error, _changeset} ->
            {:noreply, put_flash(socket, :error, "Couldn't send.")}
        end
    end
  end

  # ── Helpers ─────────────────────────────────────────────────────

  defp schedule_poll, do: Process.send_after(self(), :poll, @poll_ms)

  # Consume any operator-attached image: store it at Garry's List and
  # append its URL to the message text. The brain sees the URL in the
  # conversation and can reference it later ("use that image as the
  # logo for org X"). A failed upload is dropped silently — the chat
  # message still goes through.
  defp append_chat_images(socket, content) do
    urls =
      consume_uploaded_entries(socket, :chat_image, fn %{path: path}, entry ->
        bytes = File.read!(path)

        case GBrain.Garryslist.upload_file(bytes, entry.client_type) do
          {:ok, %{"url" => url}} when is_binary(url) -> {:ok, url}
          _ -> {:ok, nil}
        end
      end)
      |> Enum.reject(&is_nil/1)

    case urls do
      [] ->
        content

      urls ->
        intro =
          case length(urls) do
            1 -> "The operator attached an image."
            n -> "The operator attached #{n} images."
          end

        url_list = Enum.map_join(urls, "\n", &"🖼 #{&1}")

        refs =
          intro <>
            " Each is stored on Garry's List, ready to reference as a " <>
            "logo_url / photo_url value:\n\n" <>
            url_list <>
            "\n\nWhen asked to use one of these (as a logo, cover photo, " <>
            "headshot, etc.), pass the URL verbatim as that field when " <>
            "you propose the change set. Do NOT try to open, fetch, or " <>
            "read the file — just reference the path."

        [to_string(content), refs] |> Enum.reject(&(&1 == "")) |> Enum.join("\n\n")
    end
  end

  defp compose_upload_error(:too_large), do: "Image is too large (max 8 MB)."

  defp compose_upload_error(:not_accepted),
    do: "That file type isn't supported — use png, jpg, webp, or gif."

  defp compose_upload_error(:too_many_files), do: "One image at a time."
  defp compose_upload_error(_), do: "Couldn't attach that image."

  # Fire-and-forget: if this is the chat's first user turn (no name yet),
  # ask the auto-titler to derive a 2-5 word title and persist it. PubSub
  # picks up the rename and the sidebar refreshes.
  defp maybe_auto_title(%{name: name}, _content) when is_binary(name) and name != "", do: :ok

  defp maybe_auto_title(chat, content) do
    Chats.auto_title_async(chat, content)
    :ok
  end

  defp append_log(socket, message) do
    timestamped = {DateTime.utc_now(), message}

    log =
      [timestamped | socket.assigns.log]
      |> Enum.take(@max_log_lines)

    assign(socket, :log, log)
  end

  # Cold-mount seed for the setup-details panel. Live PubSub events
  # only land while the LV is connected, so a refresh used to wipe the
  # panel — even though `Harnesses.log_persistent/2` already writes each
  # provision-flow milestone to the machine_transitions timeline. We
  # project those rows back into the same `{at, msg}` shape the
  # in-harness log uses, so refreshes come up populated and live events
  # continue to prepend over the seed.
  defp persisted_log(harness) do
    harness
    |> Lifecycle.timeline(limit: @max_log_lines)
    |> Enum.flat_map(fn t ->
      case t.reason do
        reason when is_binary(reason) and reason != "" ->
          [{t.occurred_at, reason}]

        _ ->
          []
      end
    end)
  end

  defp ensure_user_loaded(%Message{role: :user, user: %Ecto.Association.NotLoaded{}} = msg),
    do: GBrain.Repo.preload(msg, :user)

  defp ensure_user_loaded(msg), do: msg

  defp append_unique(msgs, %Message{id: id} = msg) do
    if Enum.any?(msgs, &(&1.id == id)), do: msgs, else: msgs ++ [msg]
  end

  # Match a Message to its mirrored timeline event (created
  # synchronously inside `Harnesses.Messages.create_*` via the
  # dual-write) and append it onto the events stream. If no event
  # exists yet — e.g., a code path that bypassed the mirror — create
  # one on the spot so the LV's timeline view stays in sync with
  # whatever's in `openclaw_messages`. Idempotent across both paths.
  # Bridge: when a legacy `:message` broadcast lands without a
  # corresponding timeline event (test fixtures that insert via
  # Message.*_changeset directly), find the existing event by
  # timestamp and append it. In production the dual-write covers
  # this; missing events are a real signal, so we don't silently
  # create on the fly outside :test env.
  defp sync_events_for_message(events, harness, chat, %Message{} = msg) do
    import Ecto.Query

    found =
      from(e in TimelineEvent,
        where:
          e.harness_id == ^harness.id and
            e.thread_id == ^chat.openclaw_session_id and
            e.event_type == :text_message and
            e.occurred_at == ^msg.inserted_at,
        limit: 1,
        preload: [:actor_user]
      )
      |> GBrain.Repo.one()

    event = found || maybe_create_bridge_event(harness, chat, msg)

    case event do
      nil ->
        events

      %TimelineEvent{} = ev ->
        append_unique_event(events, maybe_attach_body(ev))
    end
  end

  # Production: a missing event = real dual-write divergence; do not
  # paper over. Test: create the event so fixtures that bypass the
  # mirror still flow through the LV.
  defp maybe_create_bridge_event(harness, chat, msg) do
    if test_env?() do
      actor_kind =
        case msg.role do
          :user -> :user
          :assistant -> :agent
          :system -> :system
        end

      case Timeline.create_text_message(harness, %{
             actor_kind: actor_kind,
             actor_user_id: if(actor_kind == :user, do: msg.user_id, else: nil),
             content: msg.content,
             thread_id: chat.openclaw_session_id,
             occurred_at: msg.inserted_at
           }) do
        {:ok, ev} -> GBrain.Repo.preload(ev, :actor_user)
        _ -> nil
      end
    end
  end

  @test_env Mix.env() == :test
  defp test_env?, do: @test_env

  # Read the chat's timeline. If the brain has never been backfilled,
  # this mount is the last-resort opportunity — the unique index
  # (`timeline_events_unique_per_moment`) makes the backfill
  # race-safe against concurrent dual-writes. Stamp on completion so
  # we never run again for this brain. Production deploys should run
  # `mix gbrain.timeline.backfill` explicitly; this is a safety net.
  defp load_events(harness, chat) do
    if needs_backfill?(harness) do
      _ = Timeline.Backfill.run(harness_id: harness.id)
    end

    Timeline.list_for_display(harness,
      thread: chat.openclaw_session_id,
      limit: @initial_page_size
    )
  end

  # A page is "full" when we got exactly :limit rows back — there may
  # be more older history to fetch. A short page means we've hit the
  # start of the thread.
  defp has_more?(events, page_size) when is_list(events),
    do: length(events) >= page_size

  defp oldest_event_id([%TimelineEvent{id: id} | _]), do: id
  defp oldest_event_id(_), do: nil

  defp needs_backfill?(%Harness{timeline_backfilled_at: nil}), do: true
  defp needs_backfill?(_), do: false

  # Cap the LV's events list so a long-lived session doesn't grow
  # the assigns unbounded. 500 covers a long chat (~5× the default
  # display window) without becoming a memory hazard.
  @events_window 500

  defp append_unique_event(events, %TimelineEvent{id: id} = event) do
    if Enum.any?(events, &(&1.id == id)) do
      events
    else
      (events ++ [event])
      |> Enum.take(-@events_window)
    end
  end

  defp maybe_attach_body(%TimelineEvent{body: %_struct{}} = event), do: event
  defp maybe_attach_body(%TimelineEvent{} = event), do: attach_body(event)

  defp attach_body(%TimelineEvent{event_type: type, body_id: body_id} = event) do
    module =
      case type do
        :text_message -> GBrain.Timeline.TextMessage
        :approval -> GBrain.Timeline.Approval
        :credit_alert -> GBrain.Timeline.CreditAlert
        :agent_lifecycle -> GBrain.Timeline.AgentLifecycle
      end

    %{event | body: GBrain.Repo.get!(module, body_id)}
  end

  # `HealthMonitor` broadcasts `{:health_change, derived}` on the
  # unified `machine_health:<machine_id>` topic whenever the derived
  # status flips. Cold mount reads the row directly so the composer is
  # correct on the first render.
  defp subscribe_health(%Harness{} = harness) do
    case Harnesses.current_machine(harness) do
      %{id: machine_id} ->
        Phoenix.PubSub.subscribe(GBrain.PubSub, GBrain.Machines.health_topic(machine_id))

      nil ->
        :ok
    end
  end

  # Healthy ⇒ composer enabled. With no row yet (first probe still
  # pending after a fresh provision), default to enabled — gating on
  # absence would block legitimate chats; the monitor writes a row
  # within ~30s and we'll get the broadcast.
  defp agent_present?(%Harness{} = harness) do
    case Harnesses.current_machine(harness) do
      %{external_id: ext} = machine when is_binary(ext) ->
        case Harnesses.get_health(machine) do
          %{status: :healthy} -> true
          %{status: :starting} -> false
          %{status: _} -> false
          # No health row yet (first probe pending) — don't block
          # the composer; the monitor will write a row within ~30s
          # and we'll get the broadcast.
          nil -> true
        end

      _ ->
        false
    end
  end

  defp format_time(%DateTime{} = dt),
    do: dt |> DateTime.to_time() |> Time.truncate(:second) |> Time.to_iso8601()

  # ── Worker-error display helpers ────────────────────────────────

  defp last_worker_error(nil), do: nil
  defp last_worker_error(%{errors: []}), do: nil
  defp last_worker_error(%{errors: nil}), do: nil

  defp last_worker_error(%{errors: errors}) when is_list(errors) do
    errors
    |> List.last()
    |> case do
      %{"error" => err} -> err
      _ -> nil
    end
  end

  defp worker_failed?(nil), do: false
  defp worker_failed?(%{state: state}) when state in ["discarded", "retryable"], do: true
  defp worker_failed?(_), do: false

  # Dev-only hints. In prod the Docker adapter never runs, so these
  # never match — the generic "couldn't bring this brain online" copy
  # in `provision_failed` is what customers see. We keep these in dev
  # because the engineer running `mix gbrain.server` is the user.
  defp diagnose(error_string) when is_binary(error_string) do
    if dev?() do
      cond do
        String.contains?(error_string, "docker.sock") and
            String.contains?(error_string, "no such file") ->
          "Docker daemon isn't reachable. If you use Colima, run `colima start`. " <>
            "If you use Docker Desktop, start it. Then click Try again."

        String.contains?(error_string, "Cannot connect to the Docker daemon") ->
          "Docker daemon isn't running. Start it and click Try again."

        String.contains?(error_string, "Unable to find image") or
            String.contains?(error_string, "manifest unknown") ->
          "Runtime image gbrain-runtime:dev isn't built. Run `mix gbrain.runtime.build` " <>
            "and click Try again."

        true ->
          nil
      end
    end
  end

  defp diagnose(_), do: nil

  @dev? Mix.env() == :dev
  defp dev?, do: @dev?

  # ── Compute-layer health (lazy, cached) ─────────────────────────

  # Cache compute_health for 30s while the brain is in a silent
  # status. The probe is cheap (one Fly API GET) but we don't want to
  # hammer it on every poll — silent brains poll the same as ready
  # ones (every 2s). When the brain is ready or building, drop the
  # cached value so we re-probe immediately if it flips silent.
  @compute_health_ttl_seconds 30
  defp maybe_refresh_compute_health(socket) do
    case status_kind(socket.assigns.status) do
      :silent ->
        now = DateTime.utc_now()
        last_at = socket.assigns[:compute_health_at]

        if compute_health_stale?(last_at, now) do
          health = Harnesses.compute_health(socket.assigns.harness, now)

          socket
          |> assign(:compute_health, health)
          |> assign(:compute_health_at, now)
        else
          socket
        end

      _ ->
        socket
        |> assign(:compute_health, nil)
        |> assign(:compute_health_at, nil)
    end
  end

  defp compute_health_stale?(nil, _now), do: true

  defp compute_health_stale?(%DateTime{} = last_at, now) do
    DateTime.diff(now, last_at, :second) >= @compute_health_ttl_seconds
  end

  # Pick the headline + body shown in the silent pane. Compute-layer
  # findings beat the generic presence-only copy, because they tell
  # the user something they can act on ("brain crashed at boot,
  # reprovision") instead of restating what they already see ("agent
  # isn't responding"). Falls back to status-only copy when the probe
  # hasn't run yet (cold mount inside the cache window) or returned
  # `:ok` (compute is fine; the agent specifically is silent).
  defp silent_pane_copy(_status, {:crash_looping, _details}) do
    %{
      headline: "Agent crashed at boot.",
      body:
        "Your brain's container failed to start. This is usually a runtime image problem; resetting the brain is the next step. If it keeps happening, get in touch.",
      show_recheck?: true
    }
  end

  defp silent_pane_copy(_status, {:stopped, _details}) do
    %{
      headline: "Harness is stopped.",
      body: "Your brain isn't running right now. Reprovision it to bring it back online.",
      show_recheck?: true
    }
  end

  defp silent_pane_copy(_status, {:missing, %{reason: :no_external_id}}) do
    %{
      headline: "Harness is still being provisioned.",
      body: "Hang tight — this usually takes under a minute.",
      show_recheck?: true
    }
  end

  defp silent_pane_copy(_status, {:missing, _details}) do
    %{
      headline: "Agent has no machine.",
      body:
        "We can't find a running container for this brain on the host platform. Reprovision to recreate it.",
      show_recheck?: true
    }
  end

  defp silent_pane_copy(_status, {:error, _reason}) do
    %{
      headline: "Couldn't read the brain's host.",
      body:
        "We couldn't reach the host platform to check on this brain. The brain itself may still be fine — try Re-check in a moment.",
      show_recheck?: true
    }
  end

  # No compute-health result yet, OR compute layer says :ok — fall
  # back to the presence-driven copy keyed off the status atom.
  defp silent_pane_copy(:degraded, _) do
    %{
      headline: "Agent is reporting trouble.",
      body:
        "Your brain is reachable but reporting trouble. History is below; new messages may not land cleanly until this clears.",
      show_recheck?: false
    }
  end

  defp silent_pane_copy(:unreachable, _) do
    %{
      headline: "Agent isn't responding right now.",
      body:
        "Your brain is online but hasn't reported in for a minute or two. It usually reconnects on its own — try refreshing in a moment.",
      show_recheck?: false
    }
  end

  # ── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <div class="h-dvh flex bg-base-100 text-base-content">
      <.sidebar user={@user} harness={@harness} status={@status} section={{:chat, @chat.id}} />

      <main id="main-content" class="flex-1 min-w-0 relative flex flex-col">
        <.mobile_brain_topbar
          user={@user}
          harness={@harness}
          chat={@chat}
          status={@status}
          section={{:chat, @chat.id}}
        />
        <div class="flex-1 min-h-0 relative">
          <%= case status_kind(@status) do %>
            <% :ready -> %>
              <.chat_pane
                harness={@harness}
                chat={@chat}
                events={@events}
                has_more_events?={@has_more_events?}
                awaiting_reply?={@awaiting_reply?}
                chat_form={@chat_form}
                uploads={@uploads}
                renaming?={@renaming?}
                rename_form={@rename_form}
                credit_state={@credit_state}
              />
            <% :silent -> %>
              <.agent_silent_pane
                status={@status}
                messages={@messages}
                log={@log}
                compute_health={@compute_health}
              />
            <% kind when kind in [:building, :terminal] -> %>
              <.not_ready_pane
                harness={@harness}
                status={@status}
                provision_job={@provision_job}
                log={@log}
              />
          <% end %>
        </div>
      </main>
    </div>
    """
  end

  # ── Function components ─────────────────────────────────────────
  # Page-private. The sidebar lives in
  # `GBrainWeb.Workspace.HarnessSidebar.Components` because it's shared
  # with the skills page.

  attr :harness, :map, required: true

  # Inline system note rendered at the bottom of the chat stream
  # when the brain's period allowance + org credits drops below the
  # "could break their flow" threshold (see `compute_credit_state/2`).
  # Same visual treatment as the existing `system_message` component
  # — small, centered, italic, between paper-rule lines — so it reads
  # as a quiet message in the conversation rather than a banner
  # nagging the user from the chrome.
  #
  # Multiplayer-safe: it's computed at render time from the live
  # `:credit_state` assign, not a persisted DB row. Every viewer in
  # the org renders the same note when their LV mounts, no
  # cross-tenant message pollution.
  defp low_credit_note(assigns) do
    ~H"""
    <div
      role="status"
      class="mt-10 flex items-center gap-3 text-xs text-base-content/55"
    >
      <span class="flex-1 h-px bg-base-content/10"></span>
      <span class="px-2 italic max-w-[80%] text-center break-words">
        Running low on credit.
        <.link
          navigate={~p"/workspace/harnesses/#{@harness.id}/settings"}
          class="ml-1 underline underline-offset-4 not-italic hover:text-primary"
        >
          View bill →
        </.link>
      </span>
      <span class="flex-1 h-px bg-base-content/10"></span>
    </div>
    """
  end

  attr :harness, :map, required: true
  attr :chat, :map, required: true
  attr :events, :list, required: true
  attr :has_more_events?, :boolean, required: true
  attr :awaiting_reply?, :boolean, required: true
  attr :chat_form, :map, required: true
  attr :uploads, :map, required: true
  attr :renaming?, :boolean, required: true
  attr :rename_form, :map, required: true
  attr :credit_state, :atom, required: true

  # Chat thread, laid out with `flex-col-reverse` so the *newest*
  # message anchors to the visual bottom and the browser keeps the
  # visible top stable when older messages prepend (= visually-above)
  # via lazy-load. Inside-the-flex order: newest first in DOM, oldest
  # last; under flex-col-reverse this paints newest at the bottom.
  #
  # The `ChatThread` JS hook tracks scroll position and pushes
  # `load_older_messages` to the server when the user scrolls near the
  # visually-top edge. Throttling is server-side via `@loading_older?`.
  defp chat_pane(assigns) do
    ~H"""
    <%!-- Chat header (chat name + Rename/Delete). Lives ABOVE the
          scroll container on desktop. Hidden on mobile entirely —
          the mobile brain-topbar already shows "Brain's agent / Menu"
          and a second header strip eats too much vertical space on
          a phone. The chat is accessible from the Menu drawer
          ("Chats" section); mobile Rename/Delete are a follow-up.
          Used to live inside `#chat-thread` but flex-col-reverse
          pushed it to the visual bottom — keeping it as a sibling
          on desktop. --%>
    <header class="hidden md:block absolute inset-x-0 top-0 z-10 px-6 pt-6 pb-3 bg-base-100/95 backdrop-blur">
      <div class="max-w-3xl mx-auto w-full">
        <.chat_header
          chat={@chat}
          harness={@harness}
          renaming?={@renaming?}
          rename_form={@rename_form}
        />
      </div>
    </header>

    <%!-- Scroll container uses flex-col-reverse so the painted-bottom is
          the natural scroll origin (scrollTop=0 = visual bottom). The
          children below are DIRECT flex items — the previous version
          wrapped them in a single inner div which collapsed
          flex-col-reverse into a no-op for child ordering. DOM order
          here runs top-of-DOM → bottom-of-DOM; flex-col-reverse paints
          DOM-first as visual-bottom. So spacer + thinking-bubble +
          low-credit-note (DOM-first) all anchor near the composer at
          the visual bottom; sentinel + invisible header-spacer end up
          at the visual top. --%>
    <div
      id="chat-thread"
      phx-hook="ChatThread"
      phx-drop-target={@uploads.chat_image.ref}
      data-has-more={"#{@has_more_events?}"}
      class="absolute inset-0 overflow-y-auto overflow-x-hidden flex flex-col-reverse px-6"
    >
      <%!-- Spacer above composer (DOM-first = visual bottom). --%>
      <div class="max-w-3xl mx-auto w-full h-32 shrink-0"></div>

      <div :if={@awaiting_reply?} class="max-w-3xl mx-auto w-full">
        <.thinking_bubble harness={@harness} />
      </div>

      <div :if={@credit_state == :low} class="max-w-3xl mx-auto w-full">
        <.low_credit_note harness={@harness} />
      </div>

      <ul
        :if={@events != []}
        class="max-w-3xl mx-auto w-full flex flex-col-reverse gap-10"
      >
        <GBrainWeb.Workspace.TimelineComponents.timeline_event
          :for={event <- Enum.reverse(@events)}
          event={event}
          harness={@harness}
        />
      </ul>

      <div
        :if={@events == []}
        class="max-w-3xl mx-auto w-full text-center text-base-content/50 py-16"
      >
        No messages yet. Say something to your brain.
      </div>

      <div
        :if={@has_more_events?}
        id="chat-older-sentinel"
        class="max-w-3xl mx-auto w-full py-4 text-center text-xs text-base-content/40"
        aria-live="polite"
      >
        Loading earlier messages…
      </div>

      <%!-- Clears the fixed header on desktop. Zero-height on
            mobile since the header is hidden there. --%>
      <div class="max-w-3xl mx-auto w-full h-0 md:h-16 shrink-0"></div>
    </div>

    <.composer chat_form={@chat_form} uploads={@uploads} />
    """
  end

  attr :chat, :map, required: true
  attr :harness, :map, required: true
  attr :renaming?, :boolean, required: true
  attr :rename_form, :map, required: true

  defp chat_header(assigns) do
    ~H"""
    <div class="mb-8 flex items-baseline gap-4">
      <%= if @renaming? do %>
        <.form
          for={@rename_form}
          phx-submit="rename_save"
          phx-change="rename_validate"
          class="flex-1 flex items-baseline gap-3"
        >
          <label for="chat-name" class="sr-only">Chat name</label>
          <input
            id="chat-name"
            type="text"
            name="chat[name]"
            value={@rename_form[:name].value}
            autofocus
            maxlength="200"
            placeholder="Name this chat"
            class="display text-2xl tracking-tight flex-1 bg-transparent border-b border-base-content/30 focus:border-base-content/70 outline-none py-1"
          />
          <button
            type="submit"
            class="text-sm text-base-content/70 hover:text-base-content"
          >
            Save
          </button>
          <button
            type="button"
            phx-click="rename_cancel"
            class="text-sm text-base-content/50 hover:text-base-content/80"
          >
            Cancel
          </button>
        </.form>
      <% else %>
        <h1 class="display text-2xl tracking-tight flex-1 truncate">
          {chat_title(@chat, @harness)}
        </h1>
        <button
          type="button"
          phx-click="rename_start"
          class="text-sm text-base-content/60 hover:text-base-content"
        >
          Rename
        </button>
        <.link
          navigate={~p"/workspace/harnesses/#{@harness.id}/chats/#{@chat.id}/confirmation"}
          class="text-sm text-base-content/60 hover:text-base-content"
        >
          Delete
        </.link>
      <% end %>
    </div>
    """
  end

  attr :role, :atom, required: true
  attr :initial, :string, required: true

  defp avatar(assigns) do
    ~H"""
    <div class={
      "shrink-0 w-8 h-8 rounded-full flex items-center justify-center text-xs " <>
        if @role == :assistant, do: "bg-primary/15 text-primary",
        else: "bg-base-200 text-base-content/70"
    }>
      {@initial}
    </div>
    """
  end

  attr :harness, :map, required: true

  defp thinking_bubble(assigns) do
    ~H"""
    <div class="mt-10 flex gap-3" aria-live="polite">
      <.avatar role={:assistant} initial={String.first(@harness.name)} />
      <div class="flex-1 min-w-0">
        <p class="text-xs text-base-content/60">
          <span class="font-medium">{@harness.name}</span>
          <span class="ml-2 opacity-50">thinking…</span>
        </p>
        <div class="mt-1 inline-flex items-center gap-1.5 px-4 py-3 rounded-2xl bg-primary/10">
          <span
            class="w-1.5 h-1.5 rounded-full bg-primary/70 animate-bounce"
            style="animation-delay: 0ms"
          />
          <span
            class="w-1.5 h-1.5 rounded-full bg-primary/70 animate-bounce"
            style="animation-delay: 150ms"
          />
          <span
            class="w-1.5 h-1.5 rounded-full bg-primary/70 animate-bounce"
            style="animation-delay: 300ms"
          />
        </div>
      </div>
    </div>
    """
  end

  # Floating composer pill. Outer wrapper is pointer-events-none so messages
  # behind it stay clickable; the form re-enables pointer events for itself.
  # Translucent + backdrop-blur + soft gradient fade gives the "content slides
  # under" effect when scrolling. The textarea + ChatComposer JS hook owns
  # auto-grow, Enter-to-send, and the iOS-friendly clear-and-refocus.
  attr :chat_form, :map, required: true
  attr :uploads, :map, required: true

  defp composer(assigns) do
    ~H"""
    <div class="chat-composer-safe-bottom absolute inset-x-0 bottom-0 px-6 pt-10 pointer-events-none bg-gradient-to-t from-base-100 via-base-100/85 to-transparent">
      <.form
        for={@chat_form}
        phx-submit="send"
        phx-change="validate_compose"
        phx-hook="ChatComposer"
        phx-drop-target={@uploads.chat_image.ref}
        id="chat-composer"
        class="pointer-events-auto max-w-3xl mx-auto rounded-3xl border border-base-content/15 focus-within:border-base-content/50 transition-colors bg-base-100/95 backdrop-blur shadow-lg shadow-base-content/5"
      >
        <ul
          :if={@uploads.chat_image.entries != []}
          class="flex flex-wrap gap-x-4 gap-y-1 px-4 pt-2 text-xs text-base-content/60"
        >
          <li
            :for={entry <- @uploads.chat_image.entries}
            class="flex items-center gap-2 min-w-0 max-w-full"
          >
            <.icon name="hero-photo" class="size-4 shrink-0" />
            <span class="truncate">{entry.client_name}</span>
            <button
              type="button"
              phx-click="cancel-chat-image"
              phx-value-ref={entry.ref}
              class="text-base-content/40 hover:text-error shrink-0"
            >
              remove
            </button>
          </li>
        </ul>
        <div
          :for={err <- upload_errors(@uploads.chat_image)}
          class="px-4 pt-2 text-xs text-error"
        >
          {compose_upload_error(err)}
        </div>
        <div class="flex items-end gap-1 pl-2 pr-1.5 py-1.5">
          <label
            class="shrink-0 cursor-pointer inline-flex items-center justify-center min-h-[44px] min-w-[44px] px-2 text-base-content/45 hover:text-base-content transition-colors"
            aria-label="Attach an image"
            title="Attach an image (or drag-drop anywhere in the chat)"
          >
            <.live_file_input upload={@uploads.chat_image} class="sr-only" />
            <.icon name="hero-photo" class="size-5" />
            <span class="sr-only">Attach an image</span>
          </label>
          <textarea
            id="chat-composer-textarea"
            name="chat[content]"
            rows="1"
            placeholder="Send a message…"
            autocomplete="off"
            autofocus
            phx-update="ignore"
            class="flex-1 self-stretch px-3 py-2 bg-transparent focus:outline-none text-base-content placeholder:text-base-content/40 resize-none leading-6 max-h-60 overflow-y-auto"
          >{Phoenix.HTML.Form.input_value(@chat_form, :content)}</textarea>
          <%!-- Ghost button that visually rhymes with the photo-attach
                label on the other side of the textarea. Up-arrow
                glyph reads as "push this into the chat above," which
                is what Send does. Same tap-target floor + same
                muted-→-default hover treatment so the composer
                bookends balance instead of one side being a loud
                orange pill. --%>
          <button
            type="submit"
            aria-label="Send message"
            class="shrink-0 inline-flex items-center justify-center min-h-[44px] min-w-[44px] px-2 rounded-full text-base-content/45 hover:text-base-content transition-colors"
          >
            <.icon name="hero-arrow-up" class="size-5" />
            <span class="sr-only">Send message</span>
          </button>
        </div>
      </.form>
    </div>
    """
  end

  attr :provision_job, :map, default: nil
  attr :harness, :map, required: true
  attr :status, :atom, required: true
  attr :log, :list, required: true

  defp not_ready_pane(assigns) do
    assigns = assign(assigns, :copy, building_pane_copy(assigns.status))

    ~H"""
    <div class="absolute inset-0 overflow-y-auto overflow-x-hidden px-6 py-12">
      <div class="max-w-3xl mx-auto">
        <.provision_failed
          :if={worker_failed?(@provision_job)}
          harness={@harness}
          job={@provision_job}
        />

        <div
          :if={not worker_failed?(@provision_job)}
          class="rounded-lg border border-base-content/10 p-8 text-center"
        >
          <div class="flex items-center justify-center gap-3">
            <span
              :if={@copy.animate?}
              class="inline-block w-2 h-2 rounded-full bg-warning animate-pulse"
              aria-hidden="true"
            >
            </span>
            <p class="text-base-content/80 font-medium">{@copy.headline}</p>
          </div>
          <p class="mt-2 text-sm text-base-content/60">{@copy.subtitle}</p>
        </div>

        <.setup_log
          :if={@log != []}
          entries={@log}
          open={not worker_failed?(@provision_job) and status_kind(@status) == :building}
        />
      </div>
    </div>
    """
  end

  # Status-aware headline + subtitle for the building/terminal pane.
  # The dot pulses for *active* progress states; static/terminal states
  # stay still so the user can tell at a glance "is something
  # happening, or is this a stuck/destroyed brain?"
  defp building_pane_copy(:pending),
    do: %{
      headline: "Queued to provision",
      subtitle: "Your brain is in line. Chat opens up as soon as it's running.",
      animate?: true
    }

  defp building_pane_copy(:no_machine),
    do: %{
      headline: "Waiting on provisioning",
      subtitle: "The machine hasn't been created yet. Chat opens up as soon as it's running.",
      animate?: true
    }

  defp building_pane_copy(:provisioning),
    do: %{
      headline: "Provisioning your brain",
      subtitle: "Setting up the machine and pulling the runtime image. Usually under a minute.",
      animate?: true
    }

  defp building_pane_copy(:booting),
    do: %{
      headline: "Booting your brain",
      subtitle: "The machine is up. The agent should be reporting in any second now.",
      animate?: true
    }

  defp building_pane_copy(:upgrading),
    do: %{
      headline: "Upgrading your brain",
      subtitle: "Rolling out a new runtime image. Chat is paused until the upgrade finishes.",
      animate?: true
    }

  defp building_pane_copy(:destroying),
    do: %{
      headline: "Tearing down",
      subtitle: "The brain is being destroyed. This is one-way.",
      animate?: false
    }

  defp building_pane_copy(:stopped),
    do: %{
      headline: "Brain stopped",
      subtitle: "Restart it from the brain's settings page.",
      animate?: false
    }

  defp building_pane_copy(:destroyed),
    do: %{
      headline: "Brain destroyed",
      subtitle: "This brain is gone. Create a new one from your workspace.",
      animate?: false
    }

  defp building_pane_copy(_),
    do: %{
      headline: "Your brain isn't ready yet",
      subtitle: "Chat opens up as soon as the brain is running.",
      animate?: true
    }

  attr :status, :atom, required: true
  attr :messages, :list, required: true
  attr :log, :list, required: true
  attr :compute_health, :any, default: nil

  # The brain has been provisioned — its container is up and the
  # gateway is healthy — but the agent presence channel hasn't reported
  # in within the freshness window (`:unreachable`) or is reporting a
  # degraded gateway (`:degraded`). Distinct from `not_ready_pane`,
  # which is for "the machine doesn't exist yet."
  #
  # When `compute_health` is set, we let the compute-layer probe drive
  # the headline + body — "Brain crashed at boot" beats "Unreachable"
  # whenever we can tell the two apart. The presence-only copy stays
  # as the fallback for the case where compute is healthy but the
  # agent specifically isn't checking in.
  defp agent_silent_pane(assigns) do
    assigns = assign(assigns, :pane, silent_pane_copy(assigns.status, assigns.compute_health))

    ~H"""
    <div class="absolute inset-0 overflow-y-auto overflow-x-hidden px-6 py-12">
      <div class="max-w-3xl mx-auto space-y-6">
        <div class={["rounded-lg border p-6", status_alert_class(@status)]}>
          <p class="font-medium">{@pane.headline}</p>
          <p class="mt-1 text-sm text-base-content/70">{@pane.body}</p>
          <button
            :if={@pane.show_recheck?}
            phx-click="recheck_compute"
            class="mt-4 inline-block px-3 py-1.5 rounded-full bg-base-100 border border-base-content/20 text-xs font-medium hover:bg-base-200 transition-colors"
          >
            Re-check
          </button>
        </div>

        <div :if={@messages != []} class="space-y-3">
          <p class="text-xs uppercase tracking-wide text-base-content/40">History</p>
          <div class="rounded-lg border border-base-content/10 p-4 space-y-3 max-h-96 overflow-y-auto">
            <div :for={msg <- @messages} class="text-sm">
              <span class="font-medium">{msg.role}:</span>
              <span class="text-base-content/80">{msg.content}</span>
            </div>
          </div>
        </div>

        <.setup_log :if={@log != []} entries={@log} />
      </div>
    </div>
    """
  end

  attr :job, :map, required: true
  attr :harness, :map, required: true

  defp provision_failed(assigns) do
    assigns = assign(assigns, :hint, diagnose(last_worker_error(assigns.job)))

    ~H"""
    <section class="rounded-lg border border-error/40 bg-error/5 p-5">
      <p class="text-sm font-semibold text-error">Provisioning failed</p>

      <p class="mt-2 text-sm text-base-content/80">
        <%= if @hint do %>
          {@hint}
        <% else %>
          We couldn't bring this brain online. Try again — and if it keeps happening, get in touch.
        <% end %>
      </p>

      <.link
        navigate={~p"/workspace/harnesses/#{@harness.id}/confirmation?intent=reprovision"}
        class="mt-4 inline-block px-4 py-2 rounded-full bg-primary text-primary-content text-sm font-medium hover:bg-primary/90 transition-colors"
      >
        Try again
      </.link>
    </section>
    """
  end

  attr :entries, :list, required: true
  attr :open, :boolean, default: false

  defp setup_log(assigns) do
    ~H"""
    <details class="mt-6 group" open={@open}>
      <summary class="cursor-pointer text-xs text-base-content/50 hover:text-base-content/80 select-none">
        <span class="group-open:hidden">▸ Setup details</span>
        <span class="hidden group-open:inline">▾ Setup details</span>
        <span class="ml-2 opacity-50">{length(@entries)} events</span>
      </summary>
      <ol class="mt-2 bg-base-200/50 rounded-md max-h-64 overflow-y-auto text-xs font-mono divide-y divide-base-300/40">
        <li :for={{at, msg} <- @entries} class="flex gap-3 px-3 py-1.5">
          <span class="opacity-40 shrink-0">{format_time(at)}</span>
          <span class="break-all">{msg}</span>
        </li>
      </ol>
    </details>
    """
  end

  # ── Credit state ────────────────────────────────────────────────
  #
  # Per `feedback_billing_calm_not_anxious`: the chat surface is calm
  # by default — no badge, no persistent indicator. We compute one
  # piece of state on mount, `:credit_state`, and only render the
  # warning band when it's `:low`. BYOK brains are always `:byok`
  # (we don't track their spend). `:out` means the next inference
  # call WILL 402; the user is about to see that error in chat anyway
  # — the band would be redundant.

  defp compute_credit_state(%Harness{} = harness, org) do
    plan = settings_plan(harness)

    cond do
      plan && plan.inference.customer_key ->
        :byok

      true ->
        period = Credits.current_period_for(harness)
        org_credits = (org && org.customer_credits_cents) || 0
        classify_credit(period, org_credits)
    end
  end

  defp settings_plan(%Harness{entitlement: %{plan_id: id}}) when is_binary(id) and id != "" do
    Plans.get(id) || Plans.get("explorer")
  end

  defp settings_plan(_), do: Plans.get("explorer")

  # Threshold: max(10% of period allowance, $1). Above this combined
  # balance, calm. Below it, low. At zero (or no period), :out — the
  # user's already broken; the chat-error message handles that case.
  defp classify_credit(nil, org_credits) do
    if org_credits > 0, do: :ok, else: :out
  end

  defp classify_credit(period, org_credits) do
    remaining = period.allowance_cents - period.consumed_cents + org_credits
    threshold = max(div(period.allowance_cents, 10), 100)

    cond do
      remaining <= 0 -> :out
      remaining < threshold -> :low
      true -> :ok
    end
  end
end
