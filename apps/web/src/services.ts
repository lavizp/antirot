import { createPrismaClient } from "@antirot/db";

import { ENV } from "./env.server";

export const db = createPrismaClient(ENV);
