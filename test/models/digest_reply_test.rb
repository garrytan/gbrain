require "test_helper"

class UserReplyTest < ActiveSupport::TestCase
  # ─── Associations ───────────────────────────────────────────

  test "belongs_to digest_email" do
    reply = user_replies(:pending_reply)
    assert_instance_of UserEmail, reply.digest_email
  end

  test "belongs_to user" do
    reply = user_replies(:pending_reply)
    assert_instance_of User, reply.user
  end

  # ─── Validations ────────────────────────────────────────────

  test "validates raw_body presence" do
    reply = UserReply.new(
      digest_email: user_emails(:sent_email),
      user: users(:admin_user),
      processing_status: "pending"
    )
    refute reply.valid?
    assert_includes reply.errors[:raw_body], "can't be blank"
  end

  test "validates processing_status inclusion" do
    reply = user_replies(:pending_reply)
    reply.processing_status = "invalid"
    refute reply.valid?
  end

  # ─── Status transitions ─────────────────────────────────────

  test "mark_processed! sets status and memories" do
    reply = user_replies(:pending_reply)
    memories = [{ "category" => "personal", "content" => "Follows Wiener" }]
    reply.mark_processed!(memories)
    assert_equal "processed", reply.processing_status
    assert_equal memories, reply.extracted_memories
  end

  test "mark_failed! sets status" do
    reply = user_replies(:pending_reply)
    reply.mark_failed!("LLM error")
    assert_equal "failed", reply.processing_status
  end

  # ─── Scopes ─────────────────────────────────────────────────

  test "pending scope returns pending replies" do
    pending = UserReply.pending
    assert pending.all? { |r| r.processing_status == "pending" }
  end

  test "processed scope returns processed replies" do
    processed = UserReply.processed
    assert processed.all? { |r| r.processing_status == "processed" }
  end

  # ─── Data ───────────────────────────────────────────────────

  test "extracted_memories is a JSONB array" do
    reply = user_replies(:processed_reply)
    assert_kind_of Array, reply.extracted_memories
    assert reply.extracted_memories.first.key?("category")
  end

  test "extracted_body strips quoted text" do
    reply = user_replies(:processed_reply)
    assert_not_nil reply.extracted_body
    refute_includes reply.extracted_body, "> Hi Verified"
  end
end
