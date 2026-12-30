import { z } from "zod";

export const credentialsSchema = z.strictObject({
  baseUrl: z.string().min(1),
  account: z.string().trim().min(1),
  password: z.string().min(1),
});

export type Credentials = z.infer<typeof credentialsSchema>;
