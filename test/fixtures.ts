import redisCheckout from "../sample-logs/01-redis-timeout-checkout.log?raw";
import redisCart from "../sample-logs/02-redis-timeout-cart.log?raw";
import crashloop from "../sample-logs/03-k8s-crashloop-oomkilled.log?raw";
import imagepull from "../sample-logs/04-failed-deploy-imagepull.log?raw";
import postgres from "../sample-logs/05-postgres-conn-refused.log?raw";
import tls from "../sample-logs/06-tls-cert-expired.log?raw";

export const LOGS = { redisCheckout, redisCart, crashloop, imagepull, postgres, tls };
export const REDIS_FIX = "Raised ioredis pool size from 10 to 50 and set commandTimeout to 2s";
