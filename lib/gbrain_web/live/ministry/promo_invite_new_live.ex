defmodule GBrainWeb.Ministry.PromoInviteNewLive do
  @moduledoc """
  Mint-and-send flow at `/ministry/gratis/new`. Paste a list of
  emails, review the message, send — one unique promo URL per
  recipient. Tokens are minted only on Send, so cancelling at the
  preview step leaves no DB clutter.

  Three internal states:

      :input    — textarea + plan / trial-days picker
      :preview  — table of (email, draft message)
      :sent     — counts of sent / failed per email, with the actual
                  URLs so the operator can copy/paste if a delivery
                  bounced.
  """

  use GBrainWeb, :live_view

  alias GBrain.{Plans, Promos}
  alias GBrainWeb.Emails.PromoInviteEmail

  import GBrainWeb.MinistryChrome, only: [chrome: 1]

  require Logger

  @default_plan_id "bring-your-own-key"
  @default_trial_days 14

  @impl true
  def mount(_params, _session, socket) do
    {:ok,
     socket
     |> assign(:page_title, "ministry · new gratis")
     |> reset_to_input()}
  end

  defp reset_to_input(socket) do
    socket
    |> assign(:state, :input)
    |> assign(:raw_emails, "")
    |> assign(:plan_id, @default_plan_id)
    |> assign(:trial_days, @default_trial_days)
    |> assign(:parsed, [])
    |> assign(:results, [])
    |> assign(:error, nil)
  end

  @impl true
  def handle_event(
        "preview",
        %{"raw_emails" => raw, "plan_id" => plan_id, "trial_days" => trial_days_str},
        socket
      ) do
    case parse(raw, plan_id, trial_days_str) do
      {:ok, emails, plan_id, trial_days} ->
        {:noreply,
         socket
         |> assign(:state, :preview)
         |> assign(:raw_emails, raw)
         |> assign(:plan_id, plan_id)
         |> assign(:trial_days, trial_days)
         |> assign(:parsed, emails)
         |> assign(:error, nil)}

      {:error, reason} ->
        {:noreply, assign(socket, :error, reason)}
    end
  end

  @impl true
  def handle_event("back", _, socket) do
    {:noreply, assign(socket, :state, :input)}
  end

  @impl true
  def handle_event("cancel", _, socket) do
    {:noreply, reset_to_input(socket)}
  end

  @impl true
  def handle_event("send", _, socket) do
    %{parsed: emails, plan_id: plan_id, trial_days: trial_days} = socket.assigns
    label = "invite: #{socket.assigns.current_user.email}"
    host = GBrainWeb.Endpoint.url() |> String.trim_trailing("/")

    results =
      Enum.map(emails, fn email ->
        with {:ok, link} <-
               Promos.mint(%{
                 "plan_id" => plan_id,
                 "trial_days" => trial_days,
                 "label" => label
               }),
             url = "#{host}/gratis/#{link.token}",
             {:ok, _} <-
               email
               |> PromoInviteEmail.build(url, trial_days)
               |> GBrain.Mailer.deliver() do
          %{email: email, status: :sent, url: url}
        else
          {:error, reason} ->
            Logger.error(
              "[ministry.promo] invite delivery failed email=#{email} reason=#{inspect(reason)}"
            )

            %{email: email, status: :failed, url: nil, reason: reason}
        end
      end)

    {:noreply,
     socket
     |> assign(:state, :sent)
     |> assign(:results, results)}
  end

  @impl true
  def handle_event(
        "trial-days-changed",
        %{"value" => raw},
        socket
      ) do
    {:noreply, assign(socket, :trial_days, parse_trial_days(raw, @default_trial_days))}
  end

  @impl true
  def handle_event("plan-changed", %{"value" => plan_id}, socket) do
    {:noreply, assign(socket, :plan_id, plan_id)}
  end

  # ── Parsing ─────────────────────────────────────────────────────

  defp parse(raw, plan_id, trial_days_str) when is_binary(raw) do
    trial_days = parse_trial_days(trial_days_str, @default_trial_days)

    cond do
      is_nil(Plans.get(plan_id)) ->
        {:error, "Unknown plan: #{plan_id}"}

      trial_days < 1 or trial_days > 365 ->
        {:error, "Trial days must be between 1 and 365."}

      true ->
        emails =
          raw
          |> String.split(~r/[\s,;]+/, trim: true)
          |> Enum.map(&String.trim/1)
          |> Enum.reject(&(&1 == ""))
          |> Enum.uniq_by(&String.downcase/1)
          |> Enum.filter(&looks_like_email?/1)

        case emails do
          [] -> {:error, "No valid email addresses found in that list."}
          _ -> {:ok, emails, plan_id, trial_days}
        end
    end
  end

  defp parse_trial_days(raw, default) when is_binary(raw) do
    case Integer.parse(raw) do
      {n, ""} -> n
      _ -> default
    end
  end

  defp parse_trial_days(_, default), do: default

  defp looks_like_email?(s) do
    case String.split(s, "@", parts: 2) do
      [local, domain] when local != "" -> String.contains?(domain, ".")
      _ -> false
    end
  end

  # ── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <.chrome
      section={:gratis}
      page_title="new gratis"
      page_subtitle="bulk-mint single-use promo URLs and email each recipient their own link"
    >
      <:actions>
        <.link
          navigate={~p"/ministry/gratis"}
          class="text-sm uppercase tracking-[0.18em] text-base-content/65 hover:text-base-content underline underline-offset-4 decoration-base-content/25 hover:decoration-base-content/60 transition-colors min-h-[44px] px-2 flex items-center"
        >
          ← back to gratis
        </.link>
      </:actions>

      <div class="px-4 sm:px-8 py-6 sm:py-8">
        <%= case @state do %>
          <% :input -> %>
            <.input_form
              raw_emails={@raw_emails}
              plan_id={@plan_id}
              trial_days={@trial_days}
              plans={Plans.all()}
              error={@error}
            />
          <% :preview -> %>
            <.preview
              emails={@parsed}
              plan_id={@plan_id}
              trial_days={@trial_days}
            />
          <% :sent -> %>
            <.sent_results results={@results} />
        <% end %>
      </div>
    </.chrome>
    """
  end

  attr :raw_emails, :string, required: true
  attr :plan_id, :string, required: true
  attr :trial_days, :integer, required: true
  attr :plans, :list, required: true
  attr :error, :any

  defp input_form(assigns) do
    ~H"""
    <form phx-submit="preview" class="space-y-5">
      <label class="block">
        <span class="text-sm font-medium">Emails</span>
        <textarea
          name="raw_emails"
          rows="10"
          placeholder="alice@example.com&#10;bob@example.com"
          class="mt-1 block w-full rounded-md border border-base-content/20 px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-primary/40"
        ><%= @raw_emails %></textarea>
        <span class="block mt-1 text-xs text-base-content/55">
          One per line, or comma/space-separated. Duplicates and obvious garbage are skipped.
        </span>
      </label>

      <div class="grid grid-cols-2 gap-4">
        <label class="block">
          <span class="text-sm font-medium">Plan</span>
          <select
            name="plan_id"
            class="mt-1 block w-full rounded-md border border-base-content/20 px-3 py-2 text-sm"
          >
            <option :for={plan <- @plans} value={plan.id} selected={plan.id == @plan_id}>
              {plan.name} ({plan.id})
            </option>
          </select>
        </label>

        <label class="block">
          <span class="text-sm font-medium">Trial days</span>
          <input
            type="number"
            name="trial_days"
            min="1"
            max="365"
            value={@trial_days}
            class="mt-1 block w-full rounded-md border border-base-content/20 px-3 py-2 text-sm"
          />
        </label>
      </div>

      <p :if={@error} class="text-sm text-error">{@error}</p>

      <div class="pt-2">
        <button
          type="submit"
          class="inline-flex items-center justify-center min-h-[44px] px-5 rounded bg-base-content text-base-100 hover:bg-base-content/90 text-sm font-medium tracking-tight transition-colors"
        >
          Review messages
        </button>
      </div>
    </form>
    """
  end

  attr :emails, :list, required: true
  attr :plan_id, :string, required: true
  attr :trial_days, :integer, required: true

  defp preview(assigns) do
    ~H"""
    <div class="space-y-5">
      <div class="rounded-md border border-base-content/15 p-4 text-sm">
        <p class="font-medium">
          About to send {length(@emails)} email{if length(@emails) == 1, do: "", else: "s"}.
        </p>
        <p class="text-base-content/65 mt-1">
          Plan: <code class="text-xs">{@plan_id}</code>. Trial: <strong>{@trial_days} days</strong>.
          Each email gets one unique URL that's minted and sent in one shot.
        </p>
      </div>

      <details class="rounded-md border border-base-content/15 p-4 text-sm">
        <summary class="cursor-pointer font-medium">Preview message body</summary>
        <pre class="mt-3 text-xs font-mono whitespace-pre-wrap text-base-content/75 leading-relaxed">{preview_body(@trial_days)}</pre>
      </details>

      <ul class="rounded-md border border-base-content/15 divide-y divide-base-content/10 text-sm">
        <li :for={email <- @emails} class="px-4 py-3 flex items-center justify-between">
          <code class="text-xs">{email}</code>
          <span class="text-xs text-base-content/55">
            will receive a unique URL on send
          </span>
        </li>
      </ul>

      <div class="flex gap-3 pt-2">
        <button
          type="button"
          phx-click="send"
          class="inline-flex items-center justify-center min-h-[44px] px-5 rounded bg-base-content text-base-100 hover:bg-base-content/90 text-sm font-medium tracking-tight transition-colors"
        >
          Send {length(@emails)} email{if length(@emails) == 1, do: "", else: "s"}
        </button>
        <button
          type="button"
          phx-click="back"
          class="inline-flex items-center justify-center min-h-[44px] px-5 rounded border border-base-content/20 text-sm font-medium tracking-tight hover:bg-base-content/5 transition-colors"
        >
          Back
        </button>
      </div>
    </div>
    """
  end

  attr :results, :list, required: true

  defp sent_results(assigns) do
    assigns =
      assigns
      |> assign(:sent_count, Enum.count(assigns.results, &(&1.status == :sent)))
      |> assign(:failed_count, Enum.count(assigns.results, &(&1.status == :failed)))

    ~H"""
    <div class="space-y-5">
      <div class="rounded-md border border-base-content/15 p-4 text-sm">
        <p class="font-medium">
          Sent {@sent_count} of {length(@results)}.
        </p>
        <p :if={@failed_count > 0} class="text-error mt-1">
          {@failed_count} delivery failure{if @failed_count == 1, do: "", else: "s"} — see below; URLs are still valid and can be hand-delivered.
        </p>
      </div>

      <ul class="rounded-md border border-base-content/15 divide-y divide-base-content/10 text-sm">
        <li :for={r <- @results} class="px-4 py-3 flex items-start justify-between gap-4">
          <div class="min-w-0">
            <code class="text-xs">{r.email}</code>
            <p
              :if={r.status == :sent && r.url}
              class="mt-1 text-xs font-mono text-base-content/55 break-all"
            >
              {r.url}
            </p>
            <p :if={r.status == :failed} class="mt-1 text-xs text-error">
              delivery failed (see Sentry)
            </p>
          </div>
          <span class={["text-xs shrink-0", status_class(r.status)]}>{r.status}</span>
        </li>
      </ul>

      <div class="flex gap-3">
        <.link
          navigate={~p"/ministry/gratis"}
          class="inline-flex items-center justify-center min-h-[44px] px-5 rounded bg-base-content text-base-100 hover:bg-base-content/90 text-sm font-medium tracking-tight transition-colors"
        >
          Back to invites
        </.link>
        <button
          type="button"
          phx-click="cancel"
          class="inline-flex items-center justify-center min-h-[44px] px-5 rounded border border-base-content/20 text-sm font-medium tracking-tight hover:bg-base-content/5 transition-colors"
        >
          Send another batch
        </button>
      </div>
    </div>
    """
  end

  defp status_class(:sent), do: "text-success"
  defp status_class(:failed), do: "text-error"
  defp status_class(_), do: "text-base-content/55"

  defp preview_body(trial_days) do
    """
    Subject: Your gbrain trial link

    You're invited to gbrain.

    Click the link below to set up your brain. This link is yours and
    can only be used once. It comes with a #{trial_days}-day trial; you
    bring your own Anthropic or OpenAI key so inference costs stay on
    your account.

    https://gbrain.lol/gratis/<unique-token-per-recipient>

    If you didn't expect this, you can ignore it — no account will be
    created.
    """
  end
end
