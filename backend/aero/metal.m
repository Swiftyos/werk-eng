#import <Foundation/Foundation.h>
#import <Metal/Metal.h>

// Mirrors gpu.rs Grid. The first seven jobs and buffers follow engbench-gpu/chip.rs.
typedef struct {
    const char *source;
    size_t sizes[8], groups[7][3];
    const void *links, *spots;
    float start[4];
} Grid;

typedef struct {
    const Grid *grid;
    id<MTLComputePipelineState> kernel[7];
    id<MTLBuffer> b[7];
} Level;

static bool setup(Level *level, const Grid *g, id<MTLDevice> device) {
    level->grid = g;
    size_t total=0;
    for (int i=0;i<7;i++) total += g->sizes[i];
    if (total > device.recommendedMaxWorkingSetSize) return false;
    NSError *error = nil;
    MTLCompileOptions *options = [MTLCompileOptions new];
    if (@available(macOS 15, *)) options.mathMode = MTLMathModeSafe;
    id<MTLLibrary> lib = [device newLibraryWithSource:@(g->source) options:options error:&error];
    if (!lib) { NSLog(@"%@", error); return false; }
    NSArray *names = @[@"fill", @"wall", @"loads", @"blow", @"collide", @"clear", @"look"];
    for (int i=0; i<7; i++) {
        level->kernel[i] = [device newComputePipelineStateWithFunction:[lib newFunctionWithName:names[i]] error:&error];
        if (!level->kernel[i]) { NSLog(@"%@", error); return false; }
    }
    for (int i=0; i<7; i++) {
        level->b[i] = [device newBufferWithLength:MAX(16,g->sizes[i]) options:MTLResourceStorageModeShared];
        if (!level->b[i]) return false;
    }

    if (g->sizes[2]) memcpy(level->b[2].contents,g->links,g->sizes[2]);
    memcpy(level->b[3].contents,g->spots,g->sizes[3]);
    memcpy(level->b[5].contents,g->start,16);
    return true;
}

typedef id<MTLComputeCommandEncoder> Encoder;
static void bindLevel(Encoder e, Level *l) {
    [e setBuffers:l->b offsets:(NSUInteger[7]){0} withRange:NSMakeRange(0,7)];
}
static void run(Encoder e, Level *l, int i) {
    const size_t *n = l->grid->groups[i];
    if (!n[0]) return;
    [e setComputePipelineState:l->kernel[i]];
    [e dispatchThreadgroups:MTLSizeMake(n[0],n[1],n[2]) threadsPerThreadgroup:MTLSizeMake(64,1,1)];
}

// Drain the two histories in bounded chunks, including across ring wraps.
bool execute(const Grid *grid, size_t steps, size_t capacity, float *log, void *seen) {
    @autoreleasepool {
        id<MTLDevice> device = MTLCreateSystemDefaultDevice();
        Level level = {0};
        if (!device || !setup(&level,grid,device)) return false;
        fprintf(stderr,"Metal GPU: %s\n",device.name.UTF8String);
        id<MTLCommandQueue> queue = [device newCommandQueue];
        for (size_t base=0; base<steps; base+=32) @autoreleasepool {
            id<MTLCommandBuffer> command = [queue commandBuffer];
            Encoder e = [command computeCommandEncoder];
            bindLevel(e,&level);
            if (!base) run(e,&level,0);
            size_t end = MIN(steps,base+32);
            for (size_t t=base; t<end; t++) {
                run(e,&level,1); run(e,&level,2);
                if (t%16==0 && grid->groups[1][0]) run(e,&level,3);
                run(e,&level,4);
                id<MTLBuffer> tmp = level.b[0]; level.b[0]=level.b[1]; level.b[1]=tmp;
                [e setBuffers:level.b offsets:(NSUInteger[2]){0} withRange:NSMakeRange(0,2)];
            }
            if (end==steps) { run(e,&level,5); run(e,&level,6); }
            [e endEncoding]; [command commit]; [command waitUntilCompleted];
            if (command.status != MTLCommandBufferStatusCompleted) { NSLog(@"%@",command.error); return false; }
            float *notes = level.b[5].contents;
            if (notes[3]!=end) return false;
            for (size_t t=base; t<end; t++) {
                float *row = notes+4*(1+t%capacity);
                memcpy(log+6*t,row,12);
                memcpy(log+6*t+3,row+4*capacity,12);
            }
        }
        memcpy(seen,level.b[6].contents,grid->sizes[6]);
        return true;
    }
}
