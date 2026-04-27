defmodule GBrain.Repo.Migrations.CreateOpenclawMessages do
  use Ecto.Migration

  @moduledoc """
  Multi-player chat thread for an openclaw-backed brain. Anyone with
  access to the brain can drop into the chat view; everyone subscribed
  sees new messages in real time via PubSub broadcast on insert.

    role :user      — `user_id` set, attribution shown alongside content
    role :assistant — `user_id` null, message is the openclaw agent's reply

  Per-agent table on purpose: openclaw owns truth on its persistent volume,
  this is a render cache + multi-player attribution layer. When Hermes lands
  it gets `hermes_messages` separately; never a polymorphic `agent_messages`.
  """

  def change do
    create table(:openclaw_messages) do
      add :brain_id, references(:brains, on_delete: :delete_all), null: false
      add :user_id, references(:users, on_delete: :nilify_all)
      add :role, :string, null: false
      add :content, :text, null: false

      timestamps(type: :utc_datetime_usec, updated_at: false)
    end

    create index(:openclaw_messages, [:brain_id, :inserted_at])
  end
end
