defmodule GBrain.Customers do
  @moduledoc """
  Stripe customers — a thin link from a user to their Stripe Customer.

  Most users won't have a Customer record. The row is created the first
  time a user pays for something. Treat anything beyond
  `stripe_customer_id` as a Stripe-side concern (email, payment method,
  address) — query Stripe when you need it.
  """

  alias GBrain.Repo
  alias GBrain.Customers.Customer
  alias GBrain.Accounts.User

  @valid_providers ~w(anthropic openai)

  @spec get_for_user(User.t()) :: Customer.t() | nil
  def get_for_user(%User{id: user_id}), do: Repo.get_by(Customer, user_id: user_id)

  @spec get(integer()) :: Customer.t() | nil
  def get(id) when is_integer(id), do: Repo.get(Customer, id)

  @doc """
  Idempotent. Returns the user's existing Customer row, or creates one
  with the given Stripe customer id if none exists. Caller is
  responsible for creating the actual Stripe Customer object before
  passing the id in.
  """
  @spec ensure_for_user(User.t(), String.t()) ::
          {:ok, Customer.t()} | {:error, Ecto.Changeset.t()}
  def ensure_for_user(%User{} = user, stripe_customer_id) when is_binary(stripe_customer_id) do
    case get_for_user(user) do
      %Customer{} = existing ->
        {:ok, existing}

      nil ->
        %{user_id: user.id, stripe_customer_id: stripe_customer_id}
        |> Customer.changeset()
        |> Repo.insert()
    end
  end

  # ── BYOK (inference key) ───────────────────────────────────────────
  #
  # Per-customer inference-provider credentials used by the inference
  # proxy to substitute the customer's key for the platform's. See
  # docs/plans/byok.md.

  @doc """
  Read the customer's stored inference key for `provider`. Returns
  `{:ok, key}` if a key is on file AND the customer's stored provider
  matches the requested one, else `:none`. The proxy uses this to
  decide whether to use the customer's key or fall back to the
  platform key.

  Decrypts on the way out — callers get plaintext.
  """
  @spec inference_key(Customer.t() | nil, atom() | String.t()) ::
          {:ok, String.t()} | :none
  def inference_key(nil, _provider), do: :none

  def inference_key(%Customer{} = customer, provider) when is_atom(provider),
    do: inference_key(customer, Atom.to_string(provider))

  def inference_key(%Customer{} = customer, provider) when is_binary(provider) do
    case customer do
      %Customer{inference_provider: ^provider, inference_key_enc: key}
      when is_binary(key) and key != "" ->
        {:ok, key}

      _ ->
        :none
    end
  end

  @doc """
  Persist a customer's inference key. Validates the key against the
  provider's `models` endpoint before saving — a bad key fails fast
  rather than landing in the DB to surface as a 401 on the next chat
  call.

  `raw_key` is the plaintext the user pasted; we encrypt + stamp the
  hint + timestamp atomically.

  Options:

    * `:validator` — 2-arity fun `(provider, raw_key) -> :ok | {:error, reason}`
      for tests. Defaults to a real HTTP roundtrip via Req.
  """
  @spec set_inference_key(Customer.t(), String.t(), String.t(), keyword()) ::
          {:ok, Customer.t()} | {:error, term()}
  def set_inference_key(%Customer{} = customer, provider, raw_key, opts \\ [])
      when is_binary(provider) and is_binary(raw_key) do
    validator = Keyword.get(opts, :validator, &validate_provider_key/2)

    cond do
      provider not in @valid_providers ->
        {:error, {:unknown_provider, provider}}

      String.trim(raw_key) == "" ->
        {:error, :empty_key}

      true ->
        with :ok <- validator.(provider, raw_key) do
          customer
          |> Customer.set_inference_key_changeset(%{
            inference_provider: provider,
            inference_key_enc: raw_key,
            inference_key_hint: key_hint(raw_key),
            inference_key_added_at: DateTime.utc_now()
          })
          |> Repo.update()
        end
    end
  end

  @doc """
  Clear the customer's inference key. Idempotent.
  """
  @spec clear_inference_key(Customer.t()) ::
          {:ok, Customer.t()} | {:error, Ecto.Changeset.t()}
  def clear_inference_key(%Customer{} = customer) do
    customer
    |> Customer.set_inference_key_changeset(%{
      inference_provider: nil,
      inference_key_enc: nil,
      inference_key_hint: nil,
      inference_key_added_at: nil
    })
    |> Repo.update()
  end

  @doc "Providers BYOK supports today."
  @spec valid_providers() :: [String.t()]
  def valid_providers, do: @valid_providers

  @doc """
  Count of customers with a BYOK key on file (any provider). Used by
  the admin index for the per-section stat line.
  """
  @spec count_with_byok() :: non_neg_integer()
  def count_with_byok do
    import Ecto.Query

    from(c in Customer,
      where: not is_nil(c.inference_provider) and c.inference_provider != ""
    )
    |> Repo.aggregate(:count, :id)
  end

  # Last 4 chars of the plaintext key — short enough to stay safe in
  # the UI, long enough for a human to recognize a rotation.
  defp key_hint(raw_key) when is_binary(raw_key) do
    raw_key
    |> String.slice(-4, 4)
    |> String.replace_prefix("", "…")
  end

  # Real validator: round-trip the key against the provider's
  # /v1/models endpoint. Cheap GET, no side effects, no token cost
  # on the customer's account. Used as the default validator for
  # `set_inference_key/4`; tests pass a stub via `:validator`.
  defp validate_provider_key("anthropic", key) do
    Req.get("https://api.anthropic.com/v1/models",
      headers: [
        {"x-api-key", key},
        {"anthropic-version", "2023-06-01"}
      ],
      receive_timeout: 10_000
    )
    |> normalize_validation()
  end

  defp validate_provider_key("openai", key) do
    Req.get("https://api.openai.com/v1/models",
      headers: [{"authorization", "Bearer " <> key}],
      receive_timeout: 10_000
    )
    |> normalize_validation()
  end

  defp normalize_validation({:ok, %Req.Response{status: status}}) when status in 200..299,
    do: :ok

  defp normalize_validation({:ok, %Req.Response{status: 401}}), do: {:error, :invalid_key}
  defp normalize_validation({:ok, %Req.Response{status: 403}}), do: {:error, :invalid_key}

  defp normalize_validation({:ok, %Req.Response{status: status}}),
    do: {:error, {:provider_http, status}}

  defp normalize_validation({:error, reason}), do: {:error, {:network, reason}}
end
