import { runBot } from './vendor/makefun-bot.ts';
import { createRungPyramidBot } from './strategy.ts';

await runBot(createRungPyramidBot());
