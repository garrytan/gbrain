defmodule GBrain.Repo do
  use Ecto.Repo,
    otp_app: :gbrain,
    adapter: Ecto.Adapters.Postgres
end
