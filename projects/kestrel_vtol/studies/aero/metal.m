#import <Foundation/Foundation.h>
#import <Metal/Metal.h>

// Mirrors gpu.rs Grid. The first seven jobs and buffers follow engbench-gpu/chip.rs.
typedef struct {
    const char *source;
    size_t sizes[8], groups[10][3];
    const void *links, *spots;
    float start[4];
    const void *ghost;
    size_t count;
} Grid;

typedef struct {
    const Grid *grid;
    id<MTLComputePipelineState> kernel[11];
    id<MTLBuffer> b[9];
} Level;

static bool setup(Level *level, const Grid *g, id<MTLDevice> device) {
    level->grid = g;
    NSError *error = nil;
    MTLCompileOptions *options = [MTLCompileOptions new];
    if (@available(macOS 15, *)) options.mathMode = MTLMathModeSafe;
    id<MTLLibrary> lib = [device newLibraryWithSource:@(g->source) options:options error:&error];
    if (!lib) { NSLog(@"%@", error); return false; }
    NSArray *names = @[@"fill", @"bounce", @"feel", @"blow", @"collide", @"clear", @"look", @"sampleSkin", @"prolong", @"inject", @"boundaryForce"];
    for (int i=0; i<(g->count ? 11 : 8); i++) {
        level->kernel[i] = [device newComputePipelineStateWithFunction:[lib newFunctionWithName:names[i]] error:&error];
        if (!level->kernel[i]) { NSLog(@"%@", error); return false; }
    }
    for (int i=0; i<8; i++) {
        level->b[i] = [device newBufferWithLength:MAX(16,g->sizes[i]) options:MTLResourceStorageModeShared];
        if (!level->b[i]) return false;
    }
    if (g->count) {
        level->b[8] = [device newBufferWithBytes:g->ghost length:g->count*4 options:MTLResourceStorageModeShared];
        if (!level->b[8]) return false;
    }
    if (g->sizes[2]) memcpy(level->b[2].contents,g->links,g->sizes[2]);
    memcpy(level->b[3].contents,g->spots,g->sizes[3]);
    memcpy(level->b[5].contents,g->start,16);
    return true;
}

typedef id<MTLComputeCommandEncoder> Encoder;
static void bindLevel(Encoder e, Level *l) {
    [e setBuffers:l->b offsets:(NSUInteger[9]){0} withRange:NSMakeRange(0,l->grid->count ? 9 : 8)];
}
static void run(Encoder e, Level *l, int i) {
    const size_t *n = l->grid->groups[i==10 ? 2 : i];
    if (!n[0]) return;
    [e setComputePipelineState:l->kernel[i]];
    [e dispatchThreadgroups:MTLSizeMake(n[0],n[1],n[2]) threadsPerThreadgroup:MTLSizeMake(64,1,1)];
}
static void advance(Encoder e, Level *l, size_t t) {
    run(e,l,1); run(e,l,2);
    if (!l->grid->count && t%16==0 && l->grid->sizes[2]) run(e,l,3);
    run(e,l,4);
    id<MTLBuffer> tmp = l->b[0]; l->b[0] = l->b[1]; l->b[1] = tmp;
    [e setBuffers:l->b offsets:(NSUInteger[2]){0} withRange:NSMakeRange(0,2)];
}

bool execute(const Grid *grid, const Grid *parent, size_t steps, void *log, void *seen) {
    @autoreleasepool {
        id<MTLDevice> device = MTLCreateSystemDefaultDevice();
        if (!device) return false;
        fprintf(stderr,"Metal GPU: %s, levels: %d\n",device.name.UTF8String,parent ? 2 : 1);
        Level fine = {0}, coarse = {0};
        if (!setup(&fine,grid,device) || (parent && !setup(&coarse,parent,device))) return false;
        id<MTLCommandQueue> queue = [device newCommandQueue];
        for (size_t base=0; base<steps; base+=32) @autoreleasepool {
            id<MTLCommandBuffer> command = [queue commandBuffer];
            Encoder e = [command computeCommandEncoder];
            if (!base) {
                if (parent) { bindLevel(e,&coarse); run(e,&coarse,0); }
                bindLevel(e,&fine); run(e,&fine,0);
            } else bindLevel(e,&fine);
            for (size_t t=base; t<MIN(steps,base+32); ++t) {
                if (parent) {
                    uint halfStep=t%2;
                    if (!halfStep) {
                        bindLevel(e,&coarse);
                        // The coarse vehicle is covered. Use the fine filtered force
                        // for the external open boundary instead of double-counting it.
                        if (t%32==0) {
                            [e setBuffer:coarse.b[5] offset:0 atIndex:12];
                            [e setBuffer:fine.b[5] offset:0 atIndex:13];
                            run(e,&fine,10);
                            run(e,&coarse,3);
                        }
                        run(e,&coarse,4);
                        id<MTLBuffer> swap = coarse.b[0]; coarse.b[0]=coarse.b[1]; coarse.b[1]=swap;
                        bindLevel(e,&fine);
                        [e setBuffer:coarse.b[1] offset:0 atIndex:9]; // old
                        [e setBuffer:coarse.b[0] offset:0 atIndex:10]; // predicted
                    }
                    [e setBytes:&halfStep length:sizeof(halfStep) atIndex:11];
                    run(e,&fine,8);
                }
                advance(e,&fine,t);
                if (t>=steps*3/4 && (t+1)%5==0) run(e,&fine,7);
                if (parent && t%2) { run(e,&fine,5); run(e,&fine,9); }
                if (t+1==steps) {
                    run(e,&fine,5); run(e,&fine,6);
                    if (parent) { bindLevel(e,&coarse); run(e,&coarse,6); }
                }
            }
            [e endEncoding]; [command commit]; [command waitUntilCompleted];
            if (command.status != MTLCommandBufferStatusCompleted) { NSLog(@"%@",command.error); return false; }
        }
        if (((float *)fine.b[5].contents)[3] != steps) return false;
        if (parent) {

            if (![[NSData dataWithBytes:coarse.b[6].contents length:parent->sizes[6]] writeToFile:@"outer.flow" atomically:NO]) return false;
        }
        memcpy(log,(char *)fine.b[5].contents+16,steps*16);
        memcpy(seen,fine.b[6].contents,grid->sizes[6]);
        return [[NSData dataWithBytes:fine.b[7].contents length:grid->sizes[7]] writeToFile:@"sum.bin" atomically:NO];
    }
}
