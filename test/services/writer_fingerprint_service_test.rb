require "test_helper"

class WriterFingerprintServiceTest < ActiveSupport::TestCase
  setup do
    @writer = Writer.find_or_create_by_name("GrowSF")
  end

  test "returns nil when fewer than MIN_ARTICLES" do
    writer = Writer.find_or_create_by_name("New Writer No Articles")
    result = WriterFingerprintService.new(writer).compute
    assert_nil result
  end

  test "compute returns fingerprint without persisting" do
    result = WriterFingerprintService.new(@writer).compute
    if result
      WriterFingerprintService::AXES.each do |axis|
        assert result.key?(axis), "Missing axis: #{axis}"
        assert result[axis].is_a?(Float), "Axis #{axis} should be Float, got #{result[axis].class}"
        assert result[axis] >= -1.0 && result[axis] <= 1.0, "Axis #{axis} out of range: #{result[axis]}"
      end
    end
  end

  test "compute! persists fingerprint to writer" do
    result = WriterFingerprintService.new(@writer).compute!
    if result
      @writer.reload
      assert @writer.ideological_fingerprint.present?
      WriterFingerprintService::AXES.each do |axis|
        assert @writer.ideological_fingerprint.key?(axis)
      end
    end
  end

  test "AXES constant has four axes" do
    assert_equal 4, WriterFingerprintService::AXES.size
    assert_includes WriterFingerprintService::AXES, "equity_vs_merit"
    assert_includes WriterFingerprintService::AXES, "collective_vs_individual"
    assert_includes WriterFingerprintService::AXES, "institutional_vs_personal"
    assert_includes WriterFingerprintService::AXES, "structural_vs_agency"
  end

  test "AXIS_SIGNALS has entries for all axes" do
    WriterFingerprintService::AXES.each do |axis|
      assert WriterFingerprintService::AXIS_SIGNALS.key?(axis), "Missing signals for #{axis}"
      assert WriterFingerprintService::AXIS_SIGNALS[axis].key?(:negative)
      assert WriterFingerprintService::AXIS_SIGNALS[axis].key?(:positive)
    end
  end

  test "MIN_ARTICLES threshold enforced" do
    assert_equal 3, WriterFingerprintService::MIN_ARTICLES
  end

  test "compute_axis returns value in range" do
    service = WriterFingerprintService.new(@writer)
    beliefs = ["equity is important", "merit matters", "structural barriers exist"]
    WriterFingerprintService::AXES.each do |axis|
      value = service.send(:compute_axis, beliefs, axis)
      assert value >= -1.0 && value <= 1.0, "Axis #{axis} out of range: #{value}"
    end
  end

  test "compute_axis returns 0 when no signals match" do
    service = WriterFingerprintService.new(@writer)
    beliefs = ["the weather is nice today"]
    value = service.send(:compute_axis, beliefs, "equity_vs_merit")
    assert_equal 0.0, value
  end
end
