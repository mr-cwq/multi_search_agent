import { describe } from "vitest";

import { createMemoryStepOutputStore } from "../src/index.js";

import { describeStepOutputStoreContract } from "./support/step-output-store-contract.js";

describe("memory step output store", () => {
  describeStepOutputStoreContract("memory", () => createMemoryStepOutputStore());
});
