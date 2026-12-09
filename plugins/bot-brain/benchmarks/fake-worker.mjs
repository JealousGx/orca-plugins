// Stand-in worker for `brain benchmark --fake`: applies the task's reference change, calling no model.
import {execFileSync} from 'node:child_process';
const {BENCH_REPO:repo,BENCH_REFERENCE:ref}=process.env;
const patch=execFileSync('git',['-C',repo,'diff','--no-ext-diff','--src-prefix=a/','--dst-prefix=b/',ref+'^',ref,'--','src'],{maxBuffer:32*1024*1024});
execFileSync('git',['apply','-'],{input:patch});
console.log(JSON.stringify({tokens:{input:100,output:10,total:110},reportedCostMicros:1000}));
