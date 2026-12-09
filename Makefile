.PHONY: release-devtools

# caffeinate keeps the Mac awake while the release waits for Mozilla approval.
release-devtools:
	@caffeinate -i node tasks/release-devtools.js
