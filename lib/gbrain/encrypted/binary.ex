defmodule GBrain.Encrypted.Binary do
  use Cloak.Ecto.Binary, vault: GBrain.Vault
end
