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

  defp get(path, params) do
    Req.get("#{@base_url}#{path}",
      params: params,
      headers: headers()
    )
    |> handle_response()
  end

  defp post(path, body) do
    Req.post("#{@base_url}#{path}",
      form: body,
      headers: headers()
    )
    |> handle_response()
  end

  defp delete(path) do
    Req.delete("#{@base_url}#{path}", headers: headers())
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
