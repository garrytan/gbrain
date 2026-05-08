defmodule GBrainWeb.ConfirmationComponent do
  @moduledoc """
  Reusable, page-based confirmation pattern for destructive (or
  otherwise irreversible) actions. **Not a modal** — every
  confirmation has its own URL and renders as a full page so:

    * The action is shareable and back-buttonable.
    * Screen readers and keyboard users get a normal page, not a
      focus-trapped overlay.
    * It works without JavaScript — the form is a real form.

  The pattern: a resource (harness, org member, invitation link, …) gets a
  `…/confirmation` sub-route. `GET` renders this component; `POST`
  with `answer=yes` performs the action, `answer=no` redirects back.

  ## Why `consequences` is required

  Destructive actions surprise users. Every place this component
  mounts MUST spell out, in plain prose, what the user is about to
  cause — bullet by bullet. That removes the "wait, what does this
  actually do?" moment that drives most "I didn't mean to delete
  that" tickets. Required, not optional.

  ## Challenges — how hard is it to confirm

  Different actions warrant different friction. The `:challenge` attr
  picks the gating mechanism:

    * `:click` (default) — Confirm + Cancel buttons. Use for routine
      reversible-ish actions (revoke an invitation link, leave an org).
    * `:type_subject_name` — user must type `:subject_name` exactly to
      enable Confirm. Use for irreversible high-consequence actions
      (destroying a harness, disbanding an org, removing the last admin).

  The friction should match the worst case. A button-only confirm for
  "destroy brain" invites accidental clicks; a type-the-name challenge
  for "leave org" is condescending and slows the user down for nothing.

  ## Where to mount

  See `HarnessConfirmationLive` for the canonical wiring. To add a new
  confirmable action:

    1. Add a `…/confirmation` route on the resource.
    2. The route's LiveView assigns `confirm_form` (a Phoenix form
       with the `answer` and — for `:type_subject_name` —
       `confirmation_text` fields) and renders `<.confirmation … />`.
    3. For `:type_subject_name`: `handle_event("validate", …)` updates
       `:confirm_ready?`. For `:click`: `:confirm_ready?` is ignored.
    4. `handle_event("confirm", …)` checks the answer and dispatches.
  """

  use Phoenix.Component
  use GBrainWeb, :verified_routes

  attr :heading, :string, required: true, doc: ~s|"Destroy this brain?"|
  attr :subject_label, :string, required: true, doc: ~s|"brain", "member", "invite"|

  attr :subject_name, :string,
    required: true,
    doc:
      "human-readable identifier for the resource being acted on; for `:type_subject_name`, the user must type this exactly"

  attr :consequences, :list,
    required: true,
    doc: "list of strings — bulleted list of what happens if confirmed"

  attr :confirm_form, Phoenix.HTML.Form, required: true
  attr :confirm_label, :string, default: "Confirm"
  attr :cancel_label, :string, default: "Cancel"
  attr :cancel_path, :string, required: true

  attr :tone, :atom,
    default: :destructive,
    values: [:destructive, :neutral],
    doc: "controls accent color; :destructive uses error tones"

  attr :challenge, :atom,
    default: :click,
    values: [:click, :type_subject_name],
    doc: "gating mechanism — see module doc"

  attr :confirm_ready?, :boolean,
    default: false,
    doc:
      "live flag — true when the challenge is satisfied. Ignored for `:click` (always ready); required for `:type_subject_name`."

  attr :state, :atom,
    default: :awaiting,
    values: [:awaiting, :watching, :done],
    doc: ~s"""
    Lifecycle of the confirmation page itself:
      * `:awaiting` — render the form (default).
      * `:watching` — user has confirmed; render a progress list of
        `:progress_items` instead of the form. The parent LV updates
        items as PubSub events arrive.
      * `:done` — every progress item is finished; render the
        completion line. The parent LV redirects (usually after a
        beat) to `:done_path`.
    """

  attr :progress_items, :list,
    default: [],
    doc:
      "rendered when `state == :watching` or `:done`. Each item: `%{label: String.t(), status: :pending | :in_progress | :done}`."

  attr :progress_heading, :string,
    default: "Tearing down",
    doc: "section heading for the progress list in `:watching` / `:done` states"

  attr :done_label, :string,
    default: "Done.",
    doc: "status line rendered above the done-state action button"

  attr :done_path, :string,
    default: nil,
    doc: ~s"""
    where the done-state action button links to. When `state == :done`
    the user clicks this button explicitly — we never auto-redirect,
    because surprise navigation breaks screen-reader focus, browser
    back-button intent, and "let me read this for a second" patience.
    """

  attr :done_button_label, :string, default: "Continue"

  slot :body, doc: "optional preface prose rendered above the consequences list"

  def confirmation(assigns) do
    assigns = assign_new(assigns, :submit_disabled?, fn -> submit_disabled?(assigns) end)

    ~H"""
    <main id="main-content" class="max-w-xl mx-auto px-6 py-12 md:py-20">
      <div class={[
        "rounded-lg border p-6 md:p-8",
        @tone == :destructive && "border-error/40 bg-error/5",
        @tone == :neutral && "border-base-content/15"
      ]}>
        <h1 class="display text-2xl tracking-tight">{@heading}</h1>

        <div :if={@body != []} class="prose prose-sm max-w-none mt-3 text-base-content/80">
          {render_slot(@body)}
        </div>

        <%!-- Watching / done — replace the form + consequences with a live progress list. --%>
        <section :if={@state in [:watching, :done]} class="mt-6">
          <h2 class="text-sm font-medium uppercase tracking-wide text-base-content/60">
            {@progress_heading}
          </h2>
          <ul class="mt-3 space-y-2 text-sm">
            <li :for={item <- @progress_items} class="flex items-start gap-2.5 leading-snug">
              <span
                aria-hidden="true"
                class={[
                  "mt-[6px] inline-block w-1.5 h-1.5 rounded-full shrink-0",
                  item.status == :pending && "bg-base-content/40",
                  item.status == :in_progress && "bg-warning animate-pulse",
                  item.status == :done && "bg-success"
                ]}
              />
              <span class="flex-1">{item.label}</span>
              <span
                aria-hidden="true"
                class={[
                  "text-[10px] uppercase tracking-wider shrink-0",
                  item.status == :pending && "text-base-content/45",
                  item.status == :in_progress && "text-warning",
                  item.status == :done && "text-success"
                ]}
              >
                <%= case item.status do %>
                  <% :pending -> %>
                    Pending
                  <% :in_progress -> %>
                    Destroying
                  <% :done -> %>
                    Done
                <% end %>
              </span>
            </li>
          </ul>

          <div
            :if={@state == :done}
            class="mt-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
          >
            <p class="text-sm text-base-content/70">
              {@done_label}
            </p>
            <.link
              :if={@done_path}
              navigate={@done_path}
              class="inline-flex items-center justify-center min-h-[44px] px-5 rounded border border-base-content/25 hover:border-base-content/55 hover:bg-base-content/5 text-sm font-medium tracking-tight transition-colors"
            >
              {@done_button_label}
            </.link>
          </div>
        </section>

        <%!-- Awaiting — render the consequences + form. --%>
        <section
          :if={@state == :awaiting}
          aria-labelledby="confirmation-consequences"
          class="mt-6"
        >
          <h2
            id="confirmation-consequences"
            class="text-sm font-medium uppercase tracking-wide text-base-content/60"
          >
            What confirming will do
          </h2>
          <ul class="mt-2 space-y-2 text-sm">
            <li :for={item <- @consequences} class="flex gap-2 leading-snug">
              <span
                aria-hidden="true"
                class={[
                  "mt-[6px] inline-block w-1.5 h-1.5 rounded-full shrink-0",
                  @tone == :destructive && "bg-error",
                  @tone == :neutral && "bg-base-content/60"
                ]}
              />
              <span>{item}</span>
            </li>
          </ul>
        </section>

        <.form
          :if={@state == :awaiting}
          for={@confirm_form}
          phx-change="validate"
          phx-submit="confirm"
          class="mt-8 space-y-4"
        >
          <div :if={@challenge == :type_subject_name}>
            <label
              for={@confirm_form[:confirmation_text].id}
              class="block text-sm font-medium"
            >
              Type <span class="font-mono">{@subject_name}</span> to confirm
            </label>
            <input
              type="text"
              id={@confirm_form[:confirmation_text].id}
              name={@confirm_form[:confirmation_text].name}
              value={Phoenix.HTML.Form.input_value(@confirm_form, :confirmation_text) || ""}
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              aria-describedby="confirmation-name-help"
              aria-invalid={
                if to_string(Phoenix.HTML.Form.input_value(@confirm_form, :confirmation_text)) != "" and
                     not @confirm_ready?,
                   do: "true"
              }
              class="mt-1 block w-full rounded border border-base-content/25 bg-base-100 px-3 py-2 text-sm focus:border-base-content/55 focus:outline-none focus:ring-2 focus:ring-base-content/30"
            />
            <p id="confirmation-name-help" class="mt-1 text-xs text-base-content/55">
              Case-sensitive. This is the {@subject_label}'s name as shown above.
            </p>
          </div>

          <input type="hidden" name={@confirm_form[:answer].name} value="yes" />

          <div class="flex flex-col-reverse sm:flex-row sm:justify-end gap-3 pt-2">
            <.link
              navigate={@cancel_path}
              class="inline-flex items-center justify-center min-h-[44px] px-5 rounded border border-base-content/25 hover:border-base-content/55 hover:bg-base-content/5 text-sm font-medium tracking-tight transition-colors"
            >
              {@cancel_label}
            </.link>
            <button
              type="submit"
              disabled={@submit_disabled?}
              class={[
                "inline-flex items-center justify-center min-h-[44px] px-5 rounded text-sm font-medium tracking-tight transition-colors",
                @tone == :destructive &&
                  "bg-error text-error-content hover:bg-error/90 disabled:bg-error/30 disabled:text-error-content/70 disabled:cursor-not-allowed",
                @tone == :neutral &&
                  "bg-base-content text-base-100 hover:bg-base-content/90 disabled:bg-base-content/30 disabled:cursor-not-allowed"
              ]}
            >
              {@confirm_label}
            </button>
          </div>
        </.form>
      </div>
    </main>
    """
  end

  # `:click` is always ready; `:type_subject_name` waits for the LiveView to
  # flip `confirm_ready?` true once the typed text matches.
  defp submit_disabled?(%{challenge: :click}), do: false
  defp submit_disabled?(%{challenge: :type_subject_name, confirm_ready?: ready?}), do: not ready?
end
