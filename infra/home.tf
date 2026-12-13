# ---- Home-primary platform (platform main since 2026-12-10) -------------------------------
#
# Reads the platform's DynamoDB jobs table (read-only) in the 1-minute poll, and listens for its
# two queue-age alarms changing state. The table and the alarms are the platform's: looked up or
# matched by name, never managed here. See docs/phase-6-proposal.md.

data "aws_dynamodb_table" "jobs" {
  name = "${var.platform_prefix}-jobs"
}

# Words that must never be published, e.g. the home PC's host name. Created with a placeholder;
# the owner sets the real value out of band, so it never appears in git or Terraform state.
resource "aws_ssm_parameter" "deny_words" {
  name        = "/${local.name}/deny-words"
  description = "Comma-separated words the publisher must never write (the home PC's host name)."
  type        = "SecureString"
  value       = "unset"
  lifecycle { ignore_changes = [value] }
}

# Alarm state changes for the platform's two queue-age alarms (OK, ALARM, INSUFFICIENT_DATA).
# The function keeps only the queue (from the name's fixed suffix) and the state.
resource "aws_cloudwatch_event_rule" "alarms" {
  name        = "${local.name}-queue-age-alarms"
  description = "State changes of the platform's queue-age wake alarms."
  event_pattern = jsonencode({
    source        = ["aws.cloudwatch"]
    "detail-type" = ["CloudWatch Alarm State Change"]
    detail = {
      alarmName = [
        { prefix = "${var.platform_prefix}-workflow-queue-age-wake" },
        { prefix = "${var.platform_prefix}-gpu-queue-age-wake" },
      ]
    }
  })
}
