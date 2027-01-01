from pathlib import Path

def put(name,text,kind='dictionary'):
    p=Path(name); p.parent.mkdir(exist_ok=True,parents=True)
    p.write_text('FoamFile\n{ version 2.0; format ascii; class '+kind+'; object '+p.name+'; }\n'+text+'\n')

put('system/blockMeshDict','''
scale 1;
vertices ((-4 -4 -3.5)(4 -4 -3.5)(4 8 -3.5)(-4 8 -3.5)
          (-4 -4 4.5)(4 -4 4.5)(4 8 4.5)(-4 8 4.5));
blocks (hex (0 1 2 3 4 5 6 7) (40 60 40) simpleGrading (1 1 1));
edges ();
boundary (
 inlet {type patch; faces ((0 1 5 4)(0 3 2 1));}
 outlet {type patch; faces ((3 7 6 2)(4 5 6 7));}
 sides {type symmetry; faces ((0 4 7 3)(1 2 6 5));}
);
mergePatchPairs ();
''')
put('system/snappyHexMeshDict','''
castellatedMesh true;
snap false;
addLayers false;
geometry {
 airframe.stl {type triSurfaceMesh; name airframe;}
 wake {type searchableBox; min (-1.65 -0.85 -0.1); max (1.65 2.25 0.95);}
}
castellatedMeshControls {
 maxLocalCells 1500000; maxGlobalCells 2000000; minRefinementCells 0;
 nCellsBetweenLevels 3; maxLoadUnbalance 0.1; features ();
 refinementSurfaces {airframe {level (4 4); patchInfo {type wall;}}}
 resolveFeatureAngle 30;
 refinementRegions {wake {mode inside; levels ((1e15 2));}}
 locationInMesh (2.91 -2.91 1.01); allowFreeStandingZoneFaces true;
}
snapControls {nSmoothPatch 3; tolerance 2; nSolveIter 30; nRelaxIter 5;}
addLayersControls {
 relativeSizes true; layers {}; expansionRatio 1.2; finalLayerThickness 0.3; minThickness 0.1;
 nGrow 0; featureAngle 60; nRelaxIter 3; nSmoothSurfaceNormals 1; nSmoothNormals 3;
 nSmoothThickness 10; maxFaceThicknessRatio 0.5; maxThicknessToMedialRatio 0.3;
 minMedianAxisAngle 90; nBufferCellsNoExtrude 0; nLayerIter 50;
}
meshQualityControls {
 maxNonOrtho 65; maxBoundarySkewness 20; maxInternalSkewness 4; maxConcave 80;
 minVol 1e-13; minTetQuality 1e-15; minArea -1; minTwist 0.02; minDeterminant 0.001;
 minFaceWeight 0.05; minVolRatio 0.01; minTriangleTwist -1; nSmoothScale 4; errorReduction 0.75;
}
mergeTolerance 1e-6;
''')
put('system/decomposeParDict','numberOfSubdomains 6; method simple; simpleCoeffs { n (3 2 1); delta 0.001; }')
put('system/controlDict','''
application simpleFoam;
startFrom startTime; startTime 0; stopAt endTime; endTime 120; deltaT 1;
writeControl timeStep; writeInterval 120; writeFormat binary; runTimeModifiable false;
functions {
 loads {type forces; libs ("libforces.so"); patches (airframe); rho rhoInf; rhoInf 1.225; CofR (0 0 0.38); writeControl timeStep; writeInterval 1;}
 outflow {type surfaceFieldValue; libs ("libfieldFunctionObjects.so"); regionType patch; name outlet; operation sum; fields (phi); writeFields false; writeControl timeStep; writeInterval 1;}
}
''')
put('system/fvSchemes','''
ddtSchemes {default steadyState;}
gradSchemes {default Gauss linear;}
divSchemes {
 default none;
 div(phi,U) bounded Gauss upwind;
 div(phi,k) bounded Gauss upwind;
 div(phi,omega) bounded Gauss upwind;
 div((nuEff*dev2(T(grad(U))))) Gauss linear;
}
laplacianSchemes {default Gauss linear corrected;}
interpolationSchemes {default linear;}
snGradSchemes {default corrected;}
wallDist {method meshWave;}
''')
put('system/fvSolution','''
solvers {
 p {solver GAMG; smoother GaussSeidel; tolerance 1e-7; relTol 0.05;}
 "(U|k|omega)" {solver smoothSolver; smoother symGaussSeidel; tolerance 1e-8; relTol 0.1;}
}
SIMPLE {nNonOrthogonalCorrectors 0;}
relaxationFactors {fields {p 0.3;} equations {U 0.7; k 0.7; omega 0.7;}}
''')
put('constant/transportProperties','transportModel Newtonian; nu [0 2 -1 0 0 0 0] 1.5e-5;')
put('constant/turbulenceProperties','simulationType RAS; RAS {RASModel kOmegaSST; turbulence on; printCoeffs on;}')
for name,dim,val,wall in [('U','1 -1','(0 19.951281 1.395129)','noSlip'),('p','2 -2','0','zeroGradient'),('k','2 -2','0.06','kqRWallFunction'),('omega','0 -1','15','omegaWallFunction'),('nut','2 -1','0','nutkWallFunction')]:
    a,b=('zeroGradient','fixedValue') if name=='p' else ('calculated','calculated') if name=='nut' else ('fixedValue','zeroGradient')
    put('0/'+name,f'''dimensions [0 {dim} 0 0 0 0];
internalField uniform {val};
boundaryField {{
 inlet {{type {a}; value uniform {val};}}
 outlet {{type {b}; value uniform {val};}}
 sides {{type symmetry;}}
 airframe {{type {wall}; value uniform {val};}}
}}''','volVectorField' if name=='U' else 'volScalarField')
