#!/usr/bin/env node
import { setupWorkerNotifications } from "../src/index.mjs";

setupWorkerNotifications()
	.then((result) => {
		if (!result.ok) {
			process.exitCode = 1;
		}
	})
	.catch((err) => {
		console.error("Fatal error:", err);
		process.exitCode = 1;
	});
