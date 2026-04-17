defmodule GStack.Repo do
  use Ecto.Repo,
    otp_app: :gstack,
    adapter: Ecto.Adapters.Postgres
end
