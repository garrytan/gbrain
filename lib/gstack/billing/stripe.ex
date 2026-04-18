defmodule GStack.Billing.Stripe do
  @moduledoc """
  Thin Stripe API wrapper using Req. No SDK dependency.

  Prices are derived from the brain catalog, not created manually in
  the Stripe dashboard. Each brain tier has a `stripe_lookup_key`
  (e.g. `brain_starter_16900`) that maps to a Stripe Price. On first
  checkout, `ensure_price/1` finds or creates the Price (and its
  parent Product) automatically.

  This means adding a brain tier is just dropping a folder in
  `priv/brains/` — Stripe catches up on the first purchase.
  """

  @base_url "https://api.stripe.com/v1"

  # ── Public API ────────────────────────────────────────────────────

  @doc """
  Ensure a Stripe Price exists for the given brain tier.
  Returns `{:ok, price_id}` or `{:error, reason}`.

  Uses `lookup_key` to find existing prices. If none exists, creates
  a Product and a recurring Price in one shot.
  """
  @spec ensure_price(map()) :: {:ok, String.t()} | {:error, term()}
  def ensure_price(%{stripe_lookup_key: lookup_key} = brain) do
    case find_price_by_lookup_key(lookup_key) do
      {:ok, price_id} ->
        {:ok, price_id}

      {:error, :not_found} ->
        create_product_and_price(brain)

      {:error, _} = err ->
        err
    end
  end

  @doc """
  Create a Stripe Checkout Session for a brain tier.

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

  defp create_product_and_price(brain) do
    with {:ok, product} <- create_product(brain),
         {:ok, price_id} <- create_price(product["id"], brain) do
      {:ok, price_id}
    end
  end

  defp create_product(brain) do
    body = %{
      "name" => "gbrain #{brain.title}",
      "description" => brain.tagline,
      "metadata[brain_id]" => brain.id
    }

    post("/products", body)
  end

  defp create_price(product_id, brain) do
    body = %{
      "product" => product_id,
      "unit_amount" => Integer.to_string(brain.price_cents),
      "currency" => "usd",
      "recurring[interval]" => "month",
      "lookup_key" => brain.stripe_lookup_key,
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
    Application.get_env(:gstack, :stripe)[:secret_key] ||
      raise "Missing :gstack, :stripe, :secret_key config"
  end
end
