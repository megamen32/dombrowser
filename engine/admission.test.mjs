import {test} from 'node:test';
import assert from 'node:assert/strict';
import {MiB,memoryHeadroom,slotsFor} from './admission.mjs';

test('admission accounts for host reserve, cgroup reserve, pending allocations and hard caps',()=>{
 const base={sessions:2,owned:2,pending:1,headroom:{hostAvailableBytes:4096*MiB,cgroupAvailableBytes:2048*MiB},enabled:true,cost:256*MiB,hostMargin:1024*MiB,cgroupMargin:512*MiB,totalLimit:100,perOwnerLimit:100};
 assert.equal(slotsFor(base),5);
 assert.equal(slotsFor({...base,perOwnerLimit:4}),2);
 assert.equal(slotsFor({...base,headroom:{hostAvailableBytes:1024*MiB,cgroupAvailableBytes:2048*MiB}}),0);
 assert.equal(slotsFor({...base,headroom:{hostAvailableBytes:null,cgroupAvailableBytes:2048*MiB}}),0);
 assert.equal(slotsFor({...base,enabled:false,perOwnerLimit:5}),3);
});
test('v2 reads tightest ancestor and unlimited controller; missing controller fails closed',()=>{
 const files={'/proc/meminfo':'MemAvailable: 8192000 kB','/proc/self/cgroup':'0::/slice/service','/sys/fs/cgroup/slice/service/memory.current':'200','/sys/fs/cgroup/slice/service/memory.max':'1000','/sys/fs/cgroup/slice/memory.current':'600','/sys/fs/cgroup/slice/memory.max':'900','/sys/fs/cgroup/memory.current':'5000','/sys/fs/cgroup/memory.max':'max'};
 const read=p=>files[p]||'';
 assert.deepEqual(memoryHeadroom(read),{hostAvailableBytes:8192000*1024,cgroupAvailableBytes:300});
 assert.equal(memoryHeadroom(p=>p==='/proc/self/cgroup'?'0::/':p.endsWith('memory.current')?'1':p.endsWith('memory.max')?'max':'').cgroupAvailableBytes,null);
 assert.equal(memoryHeadroom(()=> '').cgroupAvailableBytes,0);
});
