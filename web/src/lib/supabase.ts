import { createClient } from "@supabase/supabase-js";

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const chave = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string | undefined;

export const supabaseConfigurado = Boolean(url && chave);
// Só a chave publicável vai para o navegador. Chaves secretas (service role, Fal, OpenRouter) ficam no backend.
export const supabase = createClient(url ?? "http://localhost", chave ?? "sem-chave");
