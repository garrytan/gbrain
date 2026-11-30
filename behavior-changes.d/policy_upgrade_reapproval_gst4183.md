---
kind: fix
---
An agent policy approval that no longer verifies after an upgrade or rollback is now reported as policy_upgrade_reapproval, with the gbrain policy accept <revision> line to approve the page again, instead of only reading as unapproved. Agents ask before every outside action in that scope until you accept. Approvals made by earlier versions that still verify keep working with no step.
