import { createMemoryRunStore } from "../src/adapters/memory/run-store.js";

import { describeRunStoreContract } from "./support/run-store-contract.js";

describeRunStoreContract("memory", () => createMemoryRunStore());
