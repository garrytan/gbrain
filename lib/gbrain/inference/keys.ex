defmodule GBrain.Inference.Keys do
  @moduledoc """
  Thin dispatcher across per-provider customer-key catalog modules.

  Real implementations live in:

    * `GBrain.Inference.Anthropic.Keys`
    * `GBrain.Inference.OpenAI.Keys`

  This module exists so callers that already know the provider as a
  runtime value (the wizard form, the proxy plug) can stay
  provider-agnostic. New code is welcome to call the per-provider
  modules directly — that's where every new feature should land.

  System (platform) keys live in env; nothing in this dispatcher or
  its delegates touches them.
  """

  alias GBrain.Inference.Anthropic.Keys, as: Anthropic
  alias GBrain.Inference.OpenAI.Keys, as: OpenAI
  alias GBrain.Accounts.User
  alias GBrain.Harnesses.Harness

  @type provider :: :anthropic | :openai | String.t()

  @providers ~w(anthropic openai)

  @doc """
  Set a customer key for the user's org on the given provider. Dispatches
  to the per-provider module's `set_customer_key/3`.
  """
  @spec set_customer_key(User.t(), provider(), String.t(), keyword()) ::
          {:ok, any()}
          | {:error,
             :invalid_key
             | :empty_key
             | :no_org
             | {:unknown_provider, String.t()}
             | term()}
  def set_customer_key(user, provider, raw_key, opts \\ [])

  def set_customer_key(user, provider, raw_key, opts) when is_atom(provider),
    do: set_customer_key(user, Atom.to_string(provider), raw_key, opts)

  def set_customer_key(%User{} = user, "anthropic", raw_key, opts),
    do: Anthropic.set_customer_key(user, raw_key, adapt_validator(opts, "anthropic"))

  def set_customer_key(%User{} = user, "openai", raw_key, opts),
    do: OpenAI.set_customer_key(user, raw_key, adapt_validator(opts, "openai"))

  def set_customer_key(_user, provider, _raw_key, _opts) when is_binary(provider),
    do: {:error, {:unknown_provider, provider}}

  # The per-provider modules accept a 1-arity validator (they know their
  # own provider). The dispatcher accepts a 2-arity validator so callers
  # that route across providers can stay generic. Adapt one to the other
  # by closing over the provider name.
  defp adapt_validator(opts, provider) do
    case Keyword.fetch(opts, :validator) do
      :error ->
        opts

      {:ok, validator} when is_function(validator, 2) ->
        Keyword.put(opts, :validator, fn raw_key -> validator.(provider, raw_key) end)

      {:ok, _other} ->
        opts
    end
  end

  @doc """
  Resolve the customer key for a harness + provider. Returns the key row
  on hit, or `nil` if no customer key is attached to that harness for
  that provider. The proxy treats `nil` as "use the env system key."
  """
  @spec resolve_for_harness(integer(), provider()) :: any() | nil
  def resolve_for_harness(harness_id, provider) when is_atom(provider),
    do: resolve_for_harness(harness_id, Atom.to_string(provider))

  def resolve_for_harness(harness_id, "anthropic"),
    do: Anthropic.resolve_for_harness(harness_id)

  def resolve_for_harness(harness_id, "openai"),
    do: OpenAI.resolve_for_harness(harness_id)

  def resolve_for_harness(_harness_id, _provider), do: nil

  @doc """
  Whether the harness has any customer key attached for the provider.
  """
  @spec attached?(integer(), provider()) :: boolean()
  def attached?(harness_id, provider),
    do: not is_nil(resolve_for_harness(harness_id, provider))

  @doc """
  Auto-attach every provider's active org key (if any) to a newly-
  created harness. Called from the harness creation/provision flow so
  new harnesses inherit org customer-key defaults without manual setup.
  """
  @spec auto_attach(Harness.t()) :: :ok
  def auto_attach(%Harness{} = harness) do
    :ok = Anthropic.attach_to_harness(harness)
    :ok = OpenAI.attach_to_harness(harness)
    :ok
  end

  @doc """
  List the user's active customer keys across every provider, newest first.
  Used by the account page.
  """
  @spec list_active_for_user(User.t()) :: [any()]
  def list_active_for_user(%User{} = user) do
    anthropic = Anthropic.list_active_for_user(user) |> Enum.map(&{:anthropic, &1})
    openai = OpenAI.list_active_for_user(user) |> Enum.map(&{:openai, &1})

    (anthropic ++ openai)
    |> Enum.sort_by(fn {_provider, key} -> key.inserted_at end, {:desc, DateTime})
  end

  @doc """
  Total active customer-key count across all providers and orgs. Used by the
  admin ticker.
  """
  @spec count_active_customer() :: non_neg_integer()
  def count_active_customer do
    Anthropic.count_active() + OpenAI.count_active()
  end

  @doc "Known providers we support."
  @spec providers() :: [String.t()]
  def providers, do: @providers

  @max_error_msg_chars 300

  @doc """
  Stamp a customer key with the last 4xx the provider returned. Called
  from the inference proxy on any upstream 400/401/402/403 response.
  Truncates the message to a workspace-friendly length.

  Polymorphic across the per-provider Key structs since both have the
  same column names — passes the changeset through Repo.update directly.
  """
  @spec stamp_upstream_error(struct(), String.t() | nil) :: :ok
  def stamp_upstream_error(key, msg) when is_struct(key) do
    truncated =
      (msg || "")
      |> to_string()
      |> String.slice(0, @max_error_msg_chars)

    key
    |> Ecto.Changeset.change(
      last_upstream_error_at: DateTime.utc_now(),
      last_upstream_error_msg: truncated
    )
    |> GBrain.Repo.update()

    :ok
  rescue
    # Don't let the stamp ever fail an inference call. Logging the
    # row works on every priced call; the upstream-error stamp is a
    # nice-to-have surface, not a critical write.
    _ -> :ok
  end

  @doc """
  Clear the upstream-error stamp on a key. Called on the next 2xx from
  the provider so the workspace UI doesn't show a stale "your key is
  broken" banner.

  Idempotent and silent when the stamp was already nil.
  """
  @spec clear_upstream_error(struct()) :: :ok
  def clear_upstream_error(%{last_upstream_error_at: nil}), do: :ok

  def clear_upstream_error(key) when is_struct(key) do
    key
    |> Ecto.Changeset.change(last_upstream_error_at: nil, last_upstream_error_msg: nil)
    |> GBrain.Repo.update()

    :ok
  rescue
    _ -> :ok
  end
end
