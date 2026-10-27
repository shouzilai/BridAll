"""Codec-master I2S digital health. No register writes or automatic repair."""
import re
import os
import threading
import struct
import tempfile
import hashlib
import serial
from embedded_test_model import TestCase, TestCatalog, ParameterSpec
from live_test_host import HostCase
from step_lifecycle import TestStep
BOOT_ID='i2s.boot_health'
SOAK_ID='i2s.soak_health'
def steps(prefix):
    return tuple(TestStep(stage_id=prefix+'.'+key,label=label,expected=expected,timeout_s=timeout)
        for key,label,expected,timeout in (
        ('setup','清理观测状态','WAV OFF',10),
        ('registers','核对Codec主模式寄存器','R01=0FD6，R1D=201A',10),
        ('dma','检查MCU从模式及DMA推进','cfg1=04/route=22，RX和TX均推进',10),
        ('audio','观测音频数字链路','MIC/SPK生产与实际WAV3采集连续，错误为0',7250),
        ('stop','停止观测采集','收到WAV OFF',10)))
CATALOG=TestCatalog(cases=(
    TestCase(case_id=BOOT_ID,version=1,label='I2S启动数字链路检查（单轮）',suite='smoke',kind='host_scenario',requires=('device.mesh_audio_i2s_master_v1','device.wav3'),timeout_s=35,expected_duration_s=5,
        parameters={}),
    TestCase(case_id=SOAK_ID,version=1,label='I2S数字链路长稳（2小时）',suite='stress',kind='host_scenario',requires=('device.mesh_audio_i2s_master_v1','device.wav3'),timeout_s=7250,expected_duration_s=7200,
        parameters={'duration_seconds':ParameterSpec(kind='integer',default=7200,minimum=60,maximum=7200)})))
class ObservationError(ValueError):
    """Evidence is missing or malformed; this does not establish a device failure."""

def check_registers(values):
    if not {1,0x1d}.issubset(values):
        raise ObservationError('寄存器矩阵观测不完整，无法判定R01/R1D；不认定寄存器值异常')
    if values.get(1)!=0x0fd6 or values.get(0x1d)!=0x201a:
        raise ValueError('Codec寄存器异常：期望R01=0FD6/R1D=201A，实际'+str(values))
def check_progress(before,after,seconds):
    if after[2]!=before[2] or any(b-a < seconds*50 for a,b in zip(before[:2],after[:2])):
        raise ValueError(f'MIC/SPK停滞、计数复位或丢包：{before} -> {after}')
class Capture:
    """One reader owns the explicitly selected companion port, bounded memory."""
    def __init__(self,port):
        self.port=serial.Serial(port,115200,timeout=.05)
        self.port.reset_input_buffer()
        self.output=tempfile.NamedTemporaryFile(prefix='i2s-wav-',suffix='.bin',dir=os.environ.get('PW_I2S_EVIDENCE_DIR') or None,delete=False)
        self.path=self.output.name;self.digest=hashlib.sha256()
        self.stop=threading.Event();self.state={'samples':{},'gaps':0,'error':''}
        self.thread=threading.Thread(target=self.read,daemon=True);self.thread.start()
    def read(self):
        buf=bytearray();previous={};counts={};gaps=0
        header=struct.Struct('<4sBBHIIII')
        try:
            while not self.stop.is_set():
                chunk=self.port.read(max(1,self.port.in_waiting))
                self.output.write(chunk);self.digest.update(chunk);buf.extend(chunk)
                while len(buf)>=24:
                    pos=buf.find(b'WAV3')
                    if pos<0:del buf[:-3];break
                    if pos:del buf[:pos]
                    if len(buf)<24:break
                    _,stream,channels,samples,seq,index,tick,rate=header.unpack_from(buf)
                    if stream>3 or channels!=(2 if stream==0 else 1) or not 0<samples<=160 or rate!=16000:
                        raise ValueError('WAV3头无效')
                    size=24+samples*channels*2
                    if len(buf)<size:break
                    if stream in previous:
                        oldseq,oldindex,oldn=previous[stream]
                        if seq!=(oldseq+1)&0xffffffff or index!=(oldindex+oldn)&0xffffffff:gaps+=1
                    previous[stream]=(seq,index,samples)
                    counts[stream]=counts.get(stream,0)+samples
                    del buf[:size]
                    self.state={'samples':dict(counts),'gaps':gaps,'error':''}
        except Exception as exc:self.state={'samples':dict(counts),'gaps':gaps,'error':str(exc)}
    def close(self):
        self.stop.set();self.thread.join(1);self.port.close();self.output.close()
class Run:
    duration=2.0
    prefix='i2s.boot'
    def __init__(self):
        self.phase='setup';self.deadline=0;self.values={};self.capture=None;self.failed=False
    def begin(self,ctx):
        port=os.environ.get('PW_I2S_DATA_PORT','')
        if not port:raise ValueError('必须配置PW_I2S_DATA_PORT为WAV数据口，不使用Shell口')
        self.data_port=port
        self.request(ctx,'setup','wavpair 0')
    def request(self,ctx,phase,command,new=True):
        self.phase=phase;self.deadline=ctx.now()+8
        if new:ctx.stage(self.prefix+'.'+phase,'running','等待'+command)
        ctx.send(command)
    def fail(self,ctx,reason,result='FAIL'):
        self.failed=True
        if self.capture:self.capture.close();self.capture=None
        ctx.stage(self.prefix+'.'+self.phase,'ERROR' if result=='ERROR' else 'FAIL',reason)
        # Preserve the failure first; only stop capture, never reset or repair registers.
        ctx.send('wavpair 0');ctx.done(result,reason)
    def line(self,text,ctx):
        try:self.handle(text,ctx)
        except ObservationError as exc:self.fail(ctx,str(exc),'ERROR')
        except (ValueError,KeyError) as exc:self.fail(ctx,str(exc))
    def handle(self,text,ctx):
        if '@CONSOLE_TX_DROP' in text:raise ObservationError('Console报告日志丢失，本轮观测无效')
        if self.phase=='setup' and 'WAV record OFF' in text:
            ctx.stage(self.prefix+'.setup','PASS','已停止上一轮采集')
            self.request(ctx,'registers','nauall')
        elif self.phase=='registers':
            row=re.match(r'^([0-9A-F]{4})\s+((?:[0-9A-F?\-]{4}\s*){16})$',text.strip())
            if row:
                base=int(row[1],16)
                for col,token in enumerate(row[2].split()):
                    if base+col in (1,0x1d):self.values[base+col]=int(token,16)
            if 'nauall: 88 registers' in text:
                check_registers(self.values)
                ctx.stage(self.prefix+'.registers','PASS','R01=0FD6/R1D=201A')
                self.dma=[];self.mode_seen=False;self.request(ctx,'dma','i2sstat')
        elif self.phase=='dma':
            if 'I2S1 cfg=' in text:
                if 'cfg=04/40/18 route=22' not in text:raise ValueError('MCU未配置为四线ADC从模式')
                self.mode_seen=True
            match=re.search(r'RX=([0-9A-F]{8}) TX=([0-9A-F]{8})',text)
            if match:
                if not self.mode_seen:raise ValueError('缺少MCU模式回包')
                self.mode_seen=False
                self.dma.append(tuple(int(x,16) for x in match.groups()))
                if len(self.dma)==1:self.next_dma=ctx.now()+.317
                else:
                    if any(len({p[n] for p in self.dma})<2 for n in (0,1)):
                        if len(self.dma)<4:self.next_dma=ctx.now()+.413;return
                        raise ValueError('多次观察RX或TX DMA未推进')
                    ctx.stage(self.prefix+'.dma','PASS',str(self.dma))
                    self.capture=Capture(self.data_port)
                    self.request(ctx,'audio','wavpair 6');self.mode='on'
        elif self.phase=='audio':
            if self.mode=='on' and 'WAV record ON' in text:
                self.started=ctx.now();self.previous=(0,0,0);self.last_check=self.started
                self.capture_base=dict(self.capture.state['samples']);self.mic=None;self.spk=None
                self.next_check=self.started+min(2,self.duration);self.mode='wait'
                self.deadline=self.started+self.duration+15
            elif self.mode=='stats':
                m=re.search(r'WAV (mic|spk) produced=(\d+) sent=\d+ dropped=(\d+)',text)
                if m:
                    setattr(self,m[1],(int(m[2]),int(m[3])))
                    if self.mic is not None and self.spk is not None:
                        now=ctx.now();counts=(self.mic[0],self.spk[0],self.mic[1]+self.spk[1])
                        check_progress(self.previous,counts,now-self.last_check)
                        state=self.capture.state
                        if state['error'] or state['gaps']:raise ValueError('实际WAV3采集异常：'+str(state))
                        current=state['samples']
                        for stream in (3,1):
                            if current.get(stream,0)-self.capture_base.get(stream,0)<(now-self.last_check)*8000:
                                raise ValueError('WAV3实际MIC或SPK样本不足：'+str(current))
                        self.previous=counts;self.last_check=now;self.capture_base=dict(current)
                        if now-self.started>=self.duration:
                            ctx.stage(self.prefix+'.audio','PASS',f'{now-self.started:.1f}秒 MIC/SPK持续生产，WAV3序号和样本索引连续；{counts}')
                            self.request(ctx,'stop','wavpair 0')
                        else:
                            self.next_check=min(self.started+self.duration,now+30);self.mode='wait'
                            ctx.send('i2sstat')
            elif self.mode=='wait' and 'I2S1 cfg=' in text and 'cfg=04/40/18 route=22' not in text:raise ValueError('运行中MCU模式变化')
        elif self.phase=='stop' and 'WAV record OFF' in text:
            self.capture.close()
            evidence=getattr(self.capture,'path','')
            digest=self.capture.digest.hexdigest() if hasattr(self.capture,'digest') else ''
            self.capture=None
            ctx.stage(self.prefix+'.stop','PASS','WAV OFF，数据口已关闭；WAV3证据='+evidence+' SHA256='+digest)
            ctx.done('PASS','数字链路检查通过；不代表模拟端到端听感验收')
    def tick(self,ctx):
        if self.phase=='dma' and getattr(self,'next_dma',float('inf'))<=ctx.now():
            self.next_dma=float('inf');ctx.send('i2sstat')
        if self.phase=='audio' and getattr(self,'mode','')=='wait' and ctx.now()>=self.next_check:
            self.mode='stats';self.mic=None;self.spk=None;self.reply_deadline=ctx.now()+8;ctx.send('wavstat')
        if self.phase=='audio' and getattr(self,'mode','')=='stats' and ctx.now()>getattr(self,'reply_deadline',float('inf')):
            self.fail(ctx,'等待音频统计响应超时');return
        if ctx.now()>self.deadline:self.fail(ctx,'等待阶段响应超时')
    def cancel(self,ctx):
        ctx.send('wavpair 0')
        if self.capture:self.capture.close();self.capture=None
    def __del__(self):
        if self.capture:self.capture.close()
class SoakRun(Run):
    duration=7200.0
    prefix='i2s.soak'
    def begin(self,ctx):
        value=getattr(ctx,'parameters',{}).get('duration_seconds',7200)
        self.duration=CATALOG.cases[1].parameters['duration_seconds'].validate(value,'duration_seconds')
        super().begin(ctx)
class Protocol:
    def host_case(self,case_id):
        if case_id==BOOT_ID:return HostCase(steps=steps('i2s.boot'),runner=Run)
        if case_id==SOAK_ID:return HostCase(steps=steps('i2s.soak'),runner=SoakRun)
    def steps_for(self,case):
        plan=self.host_case(case.case_id)
        return plan.steps if plan else ()
    def list_command(self):return ''
    def run_command(self,*args):raise ValueError('I2S仅支持宿主用例')
    def cancel_command(self,*args):return 'wavpair 0'
    def parse_line(self,line):return None
    def validate_listing(self,events):return []
PROTOCOL=Protocol()
