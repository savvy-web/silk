#!/usr/bin/env node
/**
 * The `scenarios` bin: runs the root command on Node and owns the process.
 */
/* v8 ignore start -- process entry; the commands are covered through their modules */
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { scenariosCommand } from "./cli.js";

Command.run(scenariosCommand, { version: "0.0.0" }).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
/* v8 ignore stop */
