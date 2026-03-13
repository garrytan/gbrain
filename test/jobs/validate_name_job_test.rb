require "test_helper"

class ValidateNameJobTest < ActiveSupport::TestCase
  setup do
    @user = users(:regular_user)
    @user.update_columns(name: "John Smith", name_flagged: false, name_flag_reason: nil, name_flagged_at: nil)
  end

  test "flags user with suspicious name" do
    NameValidationService.stubs(:validate).returns({ valid: false, reason: "suspicious_name", message: "Looks fake" })
    ValidateNameJob.new.perform(@user.id, "John Smith")

    @user.reload
    assert @user.name_flagged?
    assert_equal "suspicious_name", @user.name_flag_reason
    assert_not_nil @user.name_flagged_at
  end

  test "creates UserMemory audit trail when flagging" do
    NameValidationService.stubs(:validate).returns({ valid: false, reason: "suspicious_name", message: "Looks fake" })

    assert_difference -> { @user.memories.count }, 1 do
      ValidateNameJob.new.perform(@user.id, "John Smith")
    end

    memory = @user.memories.last
    assert_equal "fact", memory.memory_type
    assert_equal "behavior", memory.category
    assert_includes memory.content, "flagged for review"
  end

  test "flags user with famous name" do
    NameValidationService.stubs(:validate).returns({ valid: false, reason: "famous_name", message: "Notable figure" })
    ValidateNameJob.new.perform(@user.id, "John Smith")

    @user.reload
    assert @user.name_flagged?
    assert_equal "famous_name", @user.name_flag_reason
  end

  test "does not flag valid name" do
    NameValidationService.stubs(:validate).returns({ valid: true, reason: "valid", message: "" })
    ValidateNameJob.new.perform(@user.id, "John Smith")

    @user.reload
    assert_not @user.name_flagged?
  end

  test "skips if name changed since enqueue (stale)" do
    @user.update_columns(name: "Jane Doe")

    NameValidationService.expects(:validate).never
    ValidateNameJob.new.perform(@user.id, "John Smith")

    @user.reload
    assert_not @user.name_flagged?
  end

  test "skips if already flagged by fast-path (non_latin_name)" do
    @user.update_columns(name_flagged: true, name_flag_reason: "non_latin_name", name_flagged_at: Time.current)

    NameValidationService.expects(:validate).never
    ValidateNameJob.new.perform(@user.id, "John Smith")

    @user.reload
    assert @user.name_flagged?
    assert_equal "non_latin_name", @user.name_flag_reason
  end

  test "skips if already flagged by fast-path (single_name)" do
    @user.update_columns(name_flagged: true, name_flag_reason: "single_name", name_flagged_at: Time.current)

    NameValidationService.expects(:validate).never
    ValidateNameJob.new.perform(@user.id, "John Smith")

    @user.reload
    assert @user.name_flagged?
    assert_equal "single_name", @user.name_flag_reason
  end

  test "clears previous LLM flag if name now passes" do
    @user.update_columns(name_flagged: true, name_flag_reason: "suspicious_name", name_flagged_at: 1.hour.ago)

    NameValidationService.stubs(:validate).returns({ valid: true, reason: "valid", message: "" })
    ValidateNameJob.new.perform(@user.id, "John Smith")

    @user.reload
    assert_not @user.name_flagged?
    assert_nil @user.name_flag_reason
    assert_nil @user.name_flagged_at
  end

  test "does not clear non-LLM flag even if LLM says valid" do
    @user.update_columns(name_flagged: true, name_flag_reason: "non_latin_name", name_flagged_at: Time.current)

    # This case is prevented by the skip check — validate is never called
    NameValidationService.expects(:validate).never
    ValidateNameJob.new.perform(@user.id, "John Smith")

    @user.reload
    assert @user.name_flagged?
  end

  test "gracefully handles deleted user" do
    assert_nothing_raised do
      ValidateNameJob.new.perform(999_999_999, "Nonexistent User")
    end
  end

  test "fails open on API error" do
    NameValidationService.stubs(:validate).raises(Faraday::Error, "timeout")

    assert_nothing_raised do
      ValidateNameJob.new.perform(@user.id, "John Smith")
    end

    @user.reload
    assert_not @user.name_flagged?
  end
end
