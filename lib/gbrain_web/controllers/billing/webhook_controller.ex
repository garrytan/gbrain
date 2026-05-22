defmodule GBrainWeb.Billing.WebhookController do
  @moduledoc """
  Stripe webhook receiver at `POST /billing/webhooks/stripe`.

  Pipeline:

    1. Read raw body via `CacheBodyReader.read_raw_body/1` (the body
       parser cached it).
    2. Verify `Stripe-Signature` header — HMAC-SHA256 keyed by
       `:gbrain, :stripe, :webhook_secret`. Set
       `:gbrain, :stripe, :webhook_signing_required` to `false` in
       test env to bypass verification.
    3. Insert a `stripe_webhook_events` row keyed on `event.id`.
       Duplicate delivery → INSERT conflicts → handler bails. This is
       the only idempotency mechanism; every handler beneath assumes
       its event is fresh.
    4. Dispatch on `event.type`. Unknown types log + ack with 200 —
       Stripe expects 200 to stop retrying; surfacing unknowns as 4xx
       would cause unnecessary retry storms.
    5. Always reply 200 unless the request itself is malformed
       (4xx signature failures). Internal errors get logged but the
       webhook is acked — better to drop one event and investigate
       than enter a retry loop with corrupted state.

  Events handled this phase:

  - `invoice.upcoming` — mint next allowance period (eager).
  - `invoice.paid` — mark current period funded; first-invoice handler
    sets fraud_hold_until.
  - `invoice.payment_failed` — log; richer dunning UX is a later phase.
  - `customer.subscription.deleted` — null out `stripe_subscription_id`
    on the matching entitlement so it drops out of MRR. The current
    allowance period stays valid through `period_end_at` (Stripe's
    "cancel at period end" default) — we're not killing inference,
    just stopping the revenue-counting clock.
  - `payment_intent.succeeded` — deposits a credit pack into
    `customer_credits_cents` via `Credits.add_customer_credits/2`.
    Distinguishes pack purchases vs subscription invoice intents by
    metadata.kind == "credit_pack".
  - `charge.dispute.created` — freeze the org's credit operations.

  See `docs/plans/stripe-metering.md`.
  """
  use GBrainWeb, :controller

  import Ecto.Query
  require Logger

  alias GBrain.Billing.StripeSignature
  alias GBrain.{Accounts, Customers, Harnesses, Orgs}
  alias GBrain.Credits
  alias GBrain.Credits.StripeWebhookEvent
  alias GBrain.Repo
  alias GBrainWeb.CacheBodyReader

  def stripe(conn, _params) do
    with {:ok, raw_body} <- fetch_raw_body(conn),
         :ok <- verify_signature(conn, raw_body),
         {:ok, event} <- decode_event(raw_body),
         :ok <- dedup_and_dispatch(event) do
      json(conn, %{received: true})
    else
      {:error, :missing_raw_body} ->
        Logger.error("[billing/webhook] missing raw body — CacheBodyReader not wired?")
        conn |> put_status(500) |> json(%{error: "internal"})

      {:error, :signature_invalid, reason} ->
        Logger.warning("[billing/webhook] signature verification failed: #{inspect(reason)}")
        conn |> put_status(400) |> json(%{error: "invalid_signature"})

      {:error, :bad_json} ->
        Logger.warning("[billing/webhook] non-JSON body")
        conn |> put_status(400) |> json(%{error: "invalid_body"})

      :duplicate ->
        # Stripe sometimes retries; idempotency dedup means we already
        # processed this event. Ack with 200 so retries stop.
        json(conn, %{received: true, duplicate: true})

      other ->
        Logger.error("[billing/webhook] unhandled result: #{inspect(other)}")
        # Ack with 200 anyway — we don't want to enter a retry loop on
        # an internal bug. Sentry alerting picks this up via Logger.
        json(conn, %{received: true, internal_error: true})
    end
  end

  # ── pipeline steps ──────────────────────────────────────────────────

  defp fetch_raw_body(conn) do
    case CacheBodyReader.read_raw_body(conn) do
      body when is_binary(body) -> {:ok, body}
      nil -> {:error, :missing_raw_body}
    end
  end

  defp verify_signature(conn, raw_body) do
    if signing_required?() do
      [signature_header | _] = get_req_header(conn, "stripe-signature") ++ [nil]

      case StripeSignature.verify(raw_body, signature_header, webhook_secret()) do
        :ok -> :ok
        {:error, reason} -> {:error, :signature_invalid, reason}
      end
    else
      :ok
    end
  end

  defp decode_event(raw_body) do
    case Jason.decode(raw_body) do
      {:ok, %{"id" => _, "type" => _} = event} -> {:ok, event}
      _ -> {:error, :bad_json}
    end
  end

  defp dedup_and_dispatch(%{"id" => event_id, "type" => type} = event) do
    changeset =
      StripeWebhookEvent.changeset(%StripeWebhookEvent{}, %{
        stripe_event_id: event_id,
        event_type: type,
        processed_at: DateTime.utc_now(),
        raw_event: event
      })

    case Repo.insert(changeset) do
      {:ok, _} ->
        dispatch(type, event)
        :ok

      {:error, %Ecto.Changeset{errors: errors}} ->
        if Keyword.has_key?(errors, :stripe_event_id) do
          :duplicate
        else
          {:error, {:webhook_event_insert_failed, errors}}
        end
    end
  end

  # ── event handlers ──────────────────────────────────────────────────

  defp dispatch("invoice.upcoming", event), do: handle_invoice_upcoming(event)
  defp dispatch("invoice.paid", event), do: handle_invoice_paid(event)
  defp dispatch("invoice.payment_failed", event), do: handle_invoice_payment_failed(event)

  defp dispatch("customer.subscription.deleted", event),
    do: handle_subscription_deleted(event)

  defp dispatch("checkout.session.completed", event), do: handle_checkout_completed(event)

  defp dispatch("payment_intent.succeeded", event), do: handle_payment_intent_succeeded(event)
  defp dispatch("payment_intent.payment_failed", event), do: handle_payment_intent_failed(event)
  defp dispatch("charge.dispute.created", event), do: handle_dispute_created(event)

  defp dispatch(type, _event) do
    Logger.info("[billing/webhook] ignoring unknown event type: #{type}")
    :ok
  end

  defp handle_invoice_upcoming(%{"data" => %{"object" => invoice}}) do
    with {:ok, sub_id} <- extract_subscription_id(invoice),
         {:ok, period_start, period_end} <- extract_period(invoice) do
      invoice_id = invoice["id"] || ""

      case Credits.mint_or_mark_period_for_subscription(
             sub_id,
             period_start,
             period_end,
             invoice_id
           ) do
        {:ok, _period} -> :ok
        {:error, :no_entitlement} -> log_no_entitlement(sub_id, "invoice.upcoming")
        {:error, reason} -> log_handler_error("invoice.upcoming", reason)
      end
    else
      _ -> :ok
    end
  end

  defp handle_invoice_paid(%{"data" => %{"object" => invoice}}) do
    with {:ok, sub_id} <- extract_subscription_id(invoice),
         {:ok, period_start, period_end} <- extract_period(invoice) do
      invoice_id = invoice["id"] || ""

      case Credits.mint_or_mark_period_for_subscription(
             sub_id,
             period_start,
             period_end,
             invoice_id
           ) do
        {:ok, _period} ->
          case Credits.org_id_for_subscription(sub_id) do
            nil -> :ok
            org_id -> Credits.maybe_start_fraud_hold(org_id)
          end

        {:error, :no_entitlement} ->
          log_no_entitlement(sub_id, "invoice.paid")

        {:error, reason} ->
          log_handler_error("invoice.paid", reason)
      end
    else
      _ -> :ok
    end
  end

  defp handle_invoice_payment_failed(%{"data" => %{"object" => invoice}}) do
    sub_id = invoice["subscription"] || "<unknown>"

    Logger.warning(
      "[billing/webhook] invoice.payment_failed for subscription=#{sub_id} " <>
        "invoice=#{invoice["id"]} — customer card likely needs updating"
    )

    :ok
  end

  defp handle_subscription_deleted(%{"data" => %{"object" => sub}}) do
    sub_id = sub["id"]

    {cleared, _} =
      GBrain.Repo.update_all(
        from(e in GBrain.Harnesses.Entitlement, where: e.stripe_subscription_id == ^sub_id),
        set: [stripe_subscription_id: nil]
      )

    Logger.info(
      "[billing/webhook] customer.subscription.deleted: subscription=#{sub_id} — " <>
        "cleared stripe_subscription_id on #{cleared} entitlement(s). " <>
        "Current allowance period stays valid until period_end_at."
    )

    :ok
  end

  defp handle_payment_intent_succeeded(%{"data" => %{"object" => intent}}) do
    if credit_pack_intent?(intent) do
      deposit_credit_pack(intent)
    else
      :ok
    end
  end

  defp handle_payment_intent_failed(%{"data" => %{"object" => intent}}) do
    Logger.warning(
      "[billing/webhook] payment_intent.payment_failed id=#{intent["id"]} " <>
        "customer=#{intent["customer"]} — top-up did not deposit"
    )

    :ok
  end

  # Webhook fallback for the subscription-mode harness purchase. The
  # success-URL handler in CheckoutController.success/2 is the primary
  # provisioner — runs first, gets the user to their workspace fast,
  # and sends the welcome email. If the user closes the tab before the
  # redirect lands (mobile, flaky network, browser crash), this webhook
  # is the safety net: same `get_brain_by_subscription` idempotency
  # check, same row creation, no double-provision.
  #
  # Skips:
  #   * payment-mode sessions (credit-pack) — those deposit via
  #     payment_intent.succeeded.
  #   * sessions whose harness already exists (success-URL won the race).
  #   * sessions with unparseable client_reference_id (shouldn't happen
  #     from our checkout, but defensive log instead of crash).
  defp handle_checkout_completed(%{"data" => %{"object" => session}}) do
    cond do
      session["mode"] != "subscription" ->
        :ok

      not match?({:ok, _}, parse_client_ref(session["client_reference_id"])) ->
        Logger.warning(
          "[billing/webhook] checkout.session.completed: " <>
            "unparseable client_reference_id=#{inspect(session["client_reference_id"])} — " <>
            "session=#{session["id"]}"
        )

        :ok

      true ->
        provision_harness_from_session(session)
    end
  end

  defp provision_harness_from_session(session) do
    sub_id = session["subscription"]
    {:ok, {user_id, org_id, plan_id}} = parse_client_ref(session["client_reference_id"])

    case sub_id && Harnesses.get_brain_by_subscription(sub_id) do
      %Harnesses.Harness{} ->
        # Success-URL already finalized — idempotent no-op.
        :ok

      _ ->
        with %{} = user <- Accounts.get_user(user_id),
             %{} = org <- Orgs.get(org_id),
             {:ok, _} <- ensure_customer(user, session["customer"]),
             {:ok, harness} <-
               Harnesses.create(org, %{"name" => derive_harness_name(user)}, acting_user: user),
             {:ok, _entitlement} <- Harnesses.record_entitlement(harness, sub_id, plan_id),
             {:ok, _job} <- GBrain.Workers.ProvisionHarness.enqueue(harness) do
          Logger.info(
            "[billing/webhook] checkout.session.completed: " <>
              "provisioned harness=#{harness.id} for subscription=#{sub_id} " <>
              "(success-URL was likely abandoned)"
          )

          :ok
        else
          {:error, reason} ->
            Logger.error(
              "[billing/webhook] checkout.session.completed: failed to provision " <>
                "subscription=#{sub_id} — #{inspect(reason)}"
            )

            :ok

          other ->
            Logger.warning(
              "[billing/webhook] checkout.session.completed: prerequisite missing " <>
                "(user_id=#{user_id}, org_id=#{org_id}) — got #{inspect(other)}"
            )

            :ok
        end
    end
  end

  defp ensure_customer(_user, nil), do: {:ok, nil}
  defp ensure_customer(user, customer_id), do: Customers.ensure_for_user(user, customer_id)

  defp parse_client_ref(ref) when is_binary(ref) do
    case String.split(ref, ":", parts: 3) do
      [user_id_str, org_id_str, plan_id] ->
        with {user_id, ""} <- Integer.parse(user_id_str),
             {org_id, ""} <- Integer.parse(org_id_str) do
          {:ok, {user_id, org_id, plan_id}}
        else
          _ -> {:error, :invalid_ref}
        end

      _ ->
        {:error, :invalid_ref}
    end
  end

  defp parse_client_ref(_), do: {:error, :invalid_ref}

  defp derive_harness_name(user) do
    first =
      case user do
        %{name: name} when is_binary(name) and name != "" ->
          name |> String.trim() |> String.split() |> List.first()

        %{email: email} when is_binary(email) ->
          case String.split(email, "@", parts: 2) do
            [local | _] ->
              local
              |> String.split(~r/[._\-+]/, trim: true)
              |> List.first()
              |> String.capitalize()

            _ ->
              "My"
          end

        _ ->
          "My"
      end

    "#{first}'s agent"
  end

  defp handle_dispute_created(%{"data" => %{"object" => dispute}}) do
    dispute_id = dispute["id"]
    charge_id = dispute["charge"]

    # Reverse the credit-pack deposit (if any) before freezing. A dispute
    # on a subscription invoice charge won't match — that's fine, those
    # never deposited customer credits in the first place. The freeze
    # below still applies in both cases.
    reverse_result =
      if is_binary(charge_id) do
        Credits.reverse_deposit_for_dispute(charge_id, dispute_id)
      else
        {:ok, :no_match}
      end

    case reverse_result do
      {:ok, %{amount_cents: amt, balance_cents: bal}} ->
        Logger.error(
          "[billing/webhook] charge.dispute.created — reversed #{amt}¢ credit-pack deposit " <>
            "(dispute=#{dispute_id}, charge=#{charge_id}, new_balance=#{bal}¢)"
        )

      {:ok, :duplicate} ->
        Logger.info(
          "[billing/webhook] charge.dispute.created — dispute=#{dispute_id} already reversed, " <>
            "idempotent no-op"
        )

      {:ok, :no_match} ->
        Logger.info(
          "[billing/webhook] charge.dispute.created — no credit-pack deposit found for " <>
            "charge=#{charge_id} (likely a subscription invoice dispute)"
        )

      {:error, reason} ->
        Logger.error(
          "[billing/webhook] charge.dispute.created — reversal failed for " <>
            "dispute=#{dispute_id}, charge=#{charge_id}: #{inspect(reason)}"
        )
    end

    case dispute_org_id(dispute) do
      nil ->
        Logger.warning(
          "[billing/webhook] charge.dispute.created — could not resolve org from " <>
            "dispute=#{dispute_id}, charge=#{charge_id}"
        )

      org_id ->
        reason = "stripe_dispute:#{dispute_id}"

        Logger.error(
          "[billing/webhook] charge.dispute.created — freezing org #{org_id} credit ops " <>
            "(dispute=#{dispute_id}, charge=#{charge_id})"
        )

        Credits.freeze_org_credits(org_id, reason)
    end

    :ok
  end

  # ── helpers ─────────────────────────────────────────────────────────

  defp credit_pack_intent?(%{"metadata" => %{"kind" => "credit_pack"}}), do: true
  defp credit_pack_intent?(_), do: false

  defp deposit_credit_pack(intent) do
    with %{"id" => pi_id, "amount_received" => amount, "metadata" => meta} <- intent,
         %{"org_id" => org_id_str} <- meta,
         {org_id, ""} <- Integer.parse(org_id_str) do
      kind =
        case meta["source"] do
          "auto_recharge" -> "auto_recharged"
          _ -> "purchased"
        end

      source =
        case meta["source"] do
          "auto_recharge" -> "stripe_off_session"
          _ -> "stripe_checkout"
        end

      Credits.add_customer_credits(org_id, %{
        kind: kind,
        amount_cents: amount,
        source: source,
        idempotency_key: "pi:" <> pi_id,
        stripe_payment_intent_id: pi_id,
        stripe_charge_id: extract_charge_id(intent),
        metadata: meta
      })

      :ok
    else
      _ ->
        Logger.warning(
          "[billing/webhook] payment_intent.succeeded marked credit_pack but missing " <>
            "metadata.org_id or amount_received — skipping deposit (intent=#{intent["id"]})"
        )

        :ok
    end
  end

  defp dispute_org_id(%{"metadata" => %{"org_id" => org_id_str}}) when is_binary(org_id_str) do
    case Integer.parse(org_id_str) do
      {n, ""} -> n
      _ -> nil
    end
  end

  defp dispute_org_id(_), do: nil

  # Modern Stripe API (dahlia) exposes the charge on the payment_intent
  # via `latest_charge`. Older shape was a `charges.data[]` array. Try
  # both — return `nil` if neither is present (we'll just be unable to
  # auto-reverse on dispute, which the webhook handler handles).
  defp extract_charge_id(%{"latest_charge" => id}) when is_binary(id), do: id

  defp extract_charge_id(%{"charges" => %{"data" => [%{"id" => id} | _]}}) when is_binary(id),
    do: id

  defp extract_charge_id(_), do: nil

  # Stripe API version `2026-03-25.dahlia` moved subscription references
  # off the top-level `invoice.subscription` (now `null`) onto
  # `invoice.parent.subscription_details.subscription`. Keep the
  # legacy field as a fallback so older replayed events still resolve.
  defp extract_subscription_id(%{
         "parent" => %{"subscription_details" => %{"subscription" => sub}}
       })
       when is_binary(sub),
       do: {:ok, sub}

  defp extract_subscription_id(%{"subscription" => sub}) when is_binary(sub), do: {:ok, sub}
  defp extract_subscription_id(_), do: :error

  # Same Stripe API change: top-level `period_start`/`period_end` on
  # subscription invoices are now both set to the invoice's
  # *creation* timestamp (a degenerate zero-length range). The real
  # billing-cycle window lives on the line item: `lines.data[0].period`.
  # Prefer that one. Fall back to the top-level fields only when they
  # describe a non-empty window — that's the shape pre-dahlia invoices
  # and some non-subscription invoices still use.
  defp extract_period(%{
         "lines" => %{"data" => [%{"period" => %{"start" => s, "end" => e}} | _]}
       })
       when is_integer(s) and is_integer(e) and e > s do
    {:ok, DateTime.from_unix!(s), DateTime.from_unix!(e)}
  end

  defp extract_period(%{"period_start" => s, "period_end" => e})
       when is_integer(s) and is_integer(e) and e > s do
    {:ok, DateTime.from_unix!(s), DateTime.from_unix!(e)}
  end

  defp extract_period(_), do: :error

  defp log_no_entitlement(sub_id, event_type) do
    Logger.warning(
      "[billing/webhook] #{event_type} for subscription=#{sub_id} — no entitlement found, " <>
        "ignoring (this can happen if the subscription pre-dates this brain or the " <>
        "checkout-success handler hasn't completed yet)"
    )

    :ok
  end

  defp log_handler_error(event_type, reason) do
    Logger.error("[billing/webhook] #{event_type} handler error: #{inspect(reason)}")
    :ok
  end

  defp signing_required? do
    Application.get_env(:gbrain, :stripe, [])
    |> Keyword.get(:webhook_signing_required, true)
  end

  defp webhook_secret do
    Application.get_env(:gbrain, :stripe, [])
    |> Keyword.get(:webhook_secret) ||
      raise "Missing :gbrain, :stripe, :webhook_secret config"
  end
end
