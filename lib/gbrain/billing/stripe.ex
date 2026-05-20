defmodule GBrain.Billing.Stripe do
  @moduledoc """
  Thin Stripe API wrapper using Req. No SDK dependency.

  Prices are derived from the plan catalog, not created manually in
  the Stripe dashboard. Each plan tier has a `stripe.lookup_key`
  (e.g. `plan_explorer_30000`) that maps to a Stripe Price. On first
  checkout, `ensure_price/1` finds or creates the Price (and its
  parent Product) automatically.

  This means adding a plan tier is just dropping a folder in
  `priv/plans/` — Stripe catches up on the first purchase.
  """

  @base_url "https://api.stripe.com/v1"

  # ── Public API ────────────────────────────────────────────────────

  @doc """
  Ensure a Stripe Price exists for the given plan tier.
  Returns `{:ok, price_id}` or `{:error, reason}`.

  Uses `lookup_key` to find existing prices. If none exists, creates
  a Product and a recurring Price in one shot.
  """
  @spec ensure_price(map()) :: {:ok, String.t()} | {:error, term()}
  def ensure_price(%{stripe: %{lookup_key: lookup_key}} = plan) do
    case find_price_by_lookup_key(lookup_key) do
      {:ok, price_id} ->
        {:ok, price_id}

      {:error, :not_found} ->
        create_product_and_price(plan)

      {:error, _} = err ->
        err
    end
  end

  @doc """
  Create a Stripe Checkout Session for a plan tier.

  Returns `{:ok, %{session_id, url}}` — redirect the user to `url`.
  """
  @spec create_checkout_session(String.t(), keyword()) ::
          {:ok, %{session_id: String.t(), url: String.t()}} | {:error, term()}
  def create_checkout_session(price_id, opts \\ []) do
    success_url = Keyword.fetch!(opts, :success_url)
    cancel_url = Keyword.fetch!(opts, :cancel_url)

    body = %{
      "mode" => "subscription",
      "line_items[0][price]" => price_id,
      "line_items[0][quantity]" => "1",
      "success_url" => success_url,
      "cancel_url" => cancel_url
    }

    body =
      Enum.reduce(
        [
          {"client_reference_id", opts[:client_reference_id]},
          {"customer_email", opts[:customer_email]}
        ],
        body,
        fn
          {_key, nil}, acc -> acc
          {key, val}, acc -> Map.put(acc, key, val)
        end
      )

    case post("/checkout/sessions", body) do
      {:ok, %{"id" => id, "url" => url}} ->
        {:ok, %{session_id: id, url: url}}

      {:error, _} = err ->
        err
    end
  end

  @doc """
  Retrieve a completed Checkout Session by its ID.

  Returns `{:ok, session_map}` with keys like `"client_reference_id"`,
  `"subscription"`, `"customer"`, `"payment_status"`, etc.
  """
  @spec retrieve_checkout_session(String.t()) :: {:ok, map()} | {:error, term()}
  def retrieve_checkout_session(session_id) do
    get("/checkout/sessions/#{session_id}", %{})
  end

  @credit_pack_lookup_key "credit_pack_10000"
  @credit_pack_amount_cents 10_000

  @doc """
  Ensure the credit-pack Stripe Price exists. One-time price, not
  recurring. Find-or-create against `lookup_key = "credit_pack_10000"`.
  Same self-bootstrap pattern as plan tier prices — no manual setup
  in the Stripe dashboard.
  """
  @spec ensure_credit_pack_price() :: {:ok, String.t()} | {:error, term()}
  def ensure_credit_pack_price do
    case find_price_by_lookup_key(@credit_pack_lookup_key) do
      {:ok, price_id} ->
        {:ok, price_id}

      {:error, :not_found} ->
        with {:ok, product} <- create_credit_pack_product(),
             {:ok, price_id} <- create_credit_pack_price(product["id"]) do
          {:ok, price_id}
        end

      {:error, _} = err ->
        err
    end
  end

  @doc """
  Create a one-time Stripe Checkout session for a `$100` credit pack.

  Metadata stamped on both the session AND the resulting payment_intent
  drives the webhook handler:
    - `kind = "credit_pack"` — distinguishes from subscription invoices.
    - `org_id` — which org gets the credit deposited.
    - `source = "checkout"` — distinguishes manual purchase from auto-
      recharge in the credit_transactions ledger.

  Returns `{:ok, %{session_id, url}}` — redirect the customer to `url`.
  """
  @spec create_credit_pack_checkout_session(integer(), keyword()) ::
          {:ok, %{session_id: String.t(), url: String.t()}} | {:error, term()}
  def create_credit_pack_checkout_session(org_id, opts \\ []) when is_integer(org_id) do
    success_url = Keyword.fetch!(opts, :success_url)
    cancel_url = Keyword.fetch!(opts, :cancel_url)
    customer_email = opts[:customer_email]

    case ensure_credit_pack_price() do
      {:ok, price_id} ->
        body = %{
          "mode" => "payment",
          "line_items[0][price]" => price_id,
          "line_items[0][quantity]" => "1",
          "success_url" => success_url,
          "cancel_url" => cancel_url,
          "metadata[kind]" => "credit_pack",
          "metadata[org_id]" => Integer.to_string(org_id),
          "metadata[source]" => "checkout",
          # Echo the same metadata onto the PaymentIntent so the
          # payment_intent.succeeded webhook (which doesn't carry the
          # session's metadata directly) can deposit credits.
          "payment_intent_data[metadata][kind]" => "credit_pack",
          "payment_intent_data[metadata][org_id]" => Integer.to_string(org_id),
          "payment_intent_data[metadata][source]" => "checkout"
        }

        body =
          if customer_email,
            do: Map.put(body, "customer_email", customer_email),
            else: body

        case post("/checkout/sessions", body) do
          {:ok, %{"id" => id, "url" => url}} ->
            {:ok, %{session_id: id, url: url}}

          {:error, _} = err ->
            err
        end

      {:error, _} = err ->
        err
    end
  end

  @doc "The cents-amount the credit_pack SKU represents. $100.00."
  def credit_pack_amount_cents, do: @credit_pack_amount_cents

  @doc """
  Create an off-session PaymentIntent for a credit pack — used by the
  auto-recharge worker. The PaymentIntent is confirmed immediately
  against the customer's default saved payment method (`off_session:
  true`, `confirm: true`). Metadata mirrors the manual-checkout flow
  so the same `payment_intent.succeeded` webhook handler can deposit:

      metadata.kind = "credit_pack"
      metadata.org_id = <org.id>
      metadata.source = "auto_recharge"

  Outcomes:

    - `{:ok, %{status: "succeeded", id: pi_id}}` — card charged. Webhook
      will deposit the credit (idempotency_key prevents the worker from
      depositing too).
    - `{:ok, %{status: "requires_action", id: pi_id}}` — 3DS / SCA
      challenge needed. Caller emails the customer; the webhook arrives
      later when they confirm.
    - `{:error, reason}` — card declined, no PM on file, etc.

  Idempotency-Key is passed in HTTP headers to make retries safe.
  """
  @spec create_off_session_credit_pack_intent(String.t(), integer(), String.t()) ::
          {:ok, map()} | {:error, term()}
  def create_off_session_credit_pack_intent(customer_id, org_id, idempotency_key)
      when is_binary(customer_id) and is_integer(org_id) and is_binary(idempotency_key) do
    body = %{
      "amount" => Integer.to_string(@credit_pack_amount_cents),
      "currency" => "usd",
      "customer" => customer_id,
      "off_session" => "true",
      "confirm" => "true",
      "metadata[kind]" => "credit_pack",
      "metadata[org_id]" => Integer.to_string(org_id),
      "metadata[source]" => "auto_recharge"
    }

    post("/payment_intents", body, idempotency_key: idempotency_key)
  end

  @doc """
  Cancel a Stripe subscription immediately. Used when an org-admin
  destroys the harness it pays for — billing must stop before we tear
  down the compute it was paying for.

  Returns `{:ok, sub}` (Stripe's deleted-subscription payload),
  `{:ok, :already_canceled}` if the sub is already `canceled` (so
  retries are safe), or `{:error, reason}` on a real API failure.
  """
  @spec cancel_subscription(String.t()) ::
          {:ok, map()} | {:ok, :already_canceled} | {:error, term()}
  def cancel_subscription(subscription_id) when is_binary(subscription_id) do
    case delete("/subscriptions/#{subscription_id}") do
      {:ok, sub} ->
        {:ok, sub}

      {:error, "Stripe 404:" <> _} ->
        {:ok, :already_canceled}

      {:error, _} = err ->
        err
    end
  end

  @doc """
  Create a Stripe Customer Portal session for an existing customer.
  Returns `{:ok, %{url: "https://billing.stripe.com/..."}}` — redirect
  the user there to manage plans + payment methods + cancellations.
  Stripe handles the rest; we don't model plan changes in-app.
  """
  @spec create_billing_portal_session(String.t(), keyword()) ::
          {:ok, %{url: String.t()}} | {:error, term()}
  def create_billing_portal_session(customer_id, opts \\ []) when is_binary(customer_id) do
    return_url = Keyword.fetch!(opts, :return_url)

    body = %{
      "customer" => customer_id,
      "return_url" => return_url
    }

    case post("/billing_portal/sessions", body) do
      {:ok, %{"url" => url}} -> {:ok, %{url: url}}
      {:error, _} = err -> err
    end
  end

  # ── Internals ─────────────────────────────────────────────────────

  defp find_price_by_lookup_key(lookup_key) do
    case get("/prices", %{"lookup_keys[]" => lookup_key, "active" => "true"}) do
      {:ok, %{"data" => [%{"id" => price_id} | _]}} ->
        {:ok, price_id}

      {:ok, %{"data" => []}} ->
        {:error, :not_found}

      {:error, _} = err ->
        err
    end
  end

  defp create_product_and_price(plan) do
    with {:ok, product} <- create_product(plan),
         {:ok, price_id} <- create_price(product["id"], plan) do
      {:ok, price_id}
    end
  end

  defp create_credit_pack_product do
    post("/products", %{
      "name" => "gbrain credits",
      "description" => "$100.00 of inference credits — rolls over month to month.",
      "metadata[kind]" => "credit_pack"
    })
  end

  defp create_credit_pack_price(product_id) do
    body = %{
      "product" => product_id,
      "unit_amount" => Integer.to_string(@credit_pack_amount_cents),
      "currency" => "usd",
      "lookup_key" => @credit_pack_lookup_key,
      "transfer_lookup_key" => "true"
    }

    case post("/prices", body) do
      {:ok, %{"id" => price_id}} -> {:ok, price_id}
      {:error, _} = err -> err
    end
  end

  defp create_product(plan) do
    body = %{
      "name" => "gbrain #{plan.name}",
      "description" => plan.description,
      "metadata[plan_id]" => plan.id
    }

    post("/products", body)
  end

  defp create_price(product_id, plan) do
    body = %{
      "product" => product_id,
      "unit_amount" => Integer.to_string(plan.stripe.price_cents),
      "currency" => "usd",
      "recurring[interval]" => "month",
      "lookup_key" => plan.stripe.lookup_key,
      "transfer_lookup_key" => "true"
    }

    case post("/prices", body) do
      {:ok, %{"id" => price_id}} -> {:ok, price_id}
      {:error, _} = err -> err
    end
  end

  # ── HTTP helpers ──────────────────────────────────────────────────

  # Per-call Req opts read from app env so tests can inject a
  # `plug: {Req.Test, :stripe_client}` adapter without touching the
  # call sites. Production reads `[]`.
  defp req_opts do
    Application.get_env(:gbrain, :stripe_req_opts, [])
  end

  defp get(path, params) do
    Req.get(
      "#{@base_url}#{path}",
      [params: params, headers: headers()] ++ req_opts()
    )
    |> handle_response()
  end

  defp post(path, body, opts \\ []) do
    Req.post(
      "#{@base_url}#{path}",
      [form: body, headers: post_headers(opts)] ++ req_opts()
    )
    |> handle_response()
  end

  defp post_headers(opts) do
    case Keyword.get(opts, :idempotency_key) do
      nil -> headers()
      key when is_binary(key) -> headers() ++ [{"idempotency-key", key}]
    end
  end

  defp delete(path) do
    Req.delete("#{@base_url}#{path}", [headers: headers()] ++ req_opts())
    |> handle_response()
  end

  defp handle_response({:ok, %{status: status, body: body}}) when status in 200..299 do
    {:ok, body}
  end

  defp handle_response({:ok, %{status: status, body: %{"error" => error}}}) do
    {:error, "Stripe #{status}: #{error["message"] || inspect(error)}"}
  end

  defp handle_response({:ok, %{status: status, body: body}}) do
    {:error, "Stripe #{status}: #{inspect(body)}"}
  end

  defp handle_response({:error, reason}) do
    {:error, reason}
  end

  defp headers do
    [{"authorization", "Bearer #{secret_key()}"}]
  end

  defp secret_key do
    Application.get_env(:gbrain, :stripe)[:secret_key] ||
      raise "Missing :gbrain, :stripe, :secret_key config"
  end
end
