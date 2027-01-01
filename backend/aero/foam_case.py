"""Serial OpenCFD v2312 case writer. SI throughout."""

import numpy as np


def vec(x):
    return "(" + " ".join(map(str, x)) + ")"


def generate(folder, mesh, c, dx, iterations, model):
    def put(name, body, kind="dictionary"):
        p = folder / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(
            f"FoamFile\n{{ version 2.0; format ascii; class {kind}; object {p.name}; }}\n{body}\n"
        )

    surface = folder / "constant/triSurface/body.stl"
    surface.parent.mkdir(parents=True)
    mesh.export(surface)
    o = np.array(c["origin"], float)
    size = np.array(c["size"], float)
    cells = np.maximum(6, np.ceil(size / (4 * dx) - 1e-8).astype(int))
    spacing = size / cells
    lo, hi = mesh.bounds
    if np.any(lo <= o + spacing * 0.6) or np.any(hi >= o + size - spacing * 0.6):
        raise ValueError("Not enough background clearance")
    corners = [
        vec(o + size * [x, y, z])
        for z in (0, 1)
        for x, y in [(0, 0), (1, 0), (1, 1), (0, 1)]
    ]
    put(
        "system/blockMeshDict",
        f"""
scale 1;
vertices ({" ".join(corners)});
blocks (hex (0 1 2 3 4 5 6 7) {vec(cells)} simpleGrading (1 1 1));
boundary (
 inlet {{type patch; faces ((0 4 7 3));}}
 outlet {{type patch; faces ((1 2 6 5));}}
 sideYmin {{type symmetryPlane; faces ((0 1 5 4));}}
 sideYmax {{type symmetryPlane; faces ((3 7 6 2));}}
 sideZmin {{type symmetryPlane; faces ((0 3 2 1));}}
 sideZmax {{type symmetryPlane; faces ((4 5 6 7));}}
);""",
    )
    put(
        "system/snappyHexMeshDict",
        f"""
castellatedMesh true; snap true; addLayers true;
geometry {{
 body.stl {{type triSurfaceMesh; name body;}}
 wake {{type searchableBox; min {vec(lo - 0.15 * mesh.extents)}; max {vec(hi + mesh.extents * [2, 0.15, 0.15])};}}
}}
castellatedMeshControls {{
 maxLocalCells 5000000; maxGlobalCells 5000000; minRefinementCells 0;
 // Use local 2:1 balancing; multi-cell distance padding can bias transitions.
 nCellsBetweenLevels 1; maxLoadUnbalance 0.1; features ();
 refinementSurfaces {{body {{level (2 2); patchInfo {{type wall;}}}}}}
 resolveFeatureAngle 30;
 refinementRegions {{wake {{mode inside; levels ((1e15 1));}}}}
 locationInMesh {vec(o + 0.47 * spacing)}; allowFreeStandingZoneFaces true;
}}
snapControls {{nSmoothPatch 3; tolerance 2; nSolveIter 30; nRelaxIter 5;
 nFeatureSnapIter 10; implicitFeatureSnap true; explicitFeatureSnap false;}}
addLayersControls {{
 relativeSizes true; layers {{body {{nSurfaceLayers 3;}}}}
 expansionRatio 1.2; finalLayerThickness 0.3; minThickness 0.1;
 nGrow 0; featureAngle 60; nRelaxIter 3; nSmoothSurfaceNormals 1; nSmoothNormals 3;
 nSmoothThickness 10; maxFaceThicknessRatio 0.5; maxThicknessToMedialRatio 0.3;
 minMedialAxisAngle 90; nBufferCellsNoExtrude 0; nLayerIter 50;
}}
meshQualityControls {{
 maxNonOrtho 65; maxBoundarySkewness 20; maxInternalSkewness 4; maxConcave 80;
 minVol 1e-18; minTetQuality 1e-15; minArea -1; minTwist 0.02; minDeterminant 0.001;
 minFaceWeight 0.05; minVolRatio 0.01; minTriangleTwist -1; nSmoothScale 4; errorReduction 0.75;
}}
mergeTolerance 1e-7;
""",
    )
    functions = """
 loads {{type forces; libs (forces); patches (body); rho rhoInf; rhoInf {};
 CofR {}; pRef 0; writeControl timeStep; writeInterval 1; writePrecision 15;}}
 wallUnits {{type yPlus; libs (fieldFunctionObjects); writeControl writeTime;}}
""".format(c["rho"], vec(c["reference"]))
    for patch in ("inlet", "outlet"):
        functions += f"""
 {patch}Flow {{type surfaceFieldValue; libs (fieldFunctionObjects); regionType patch;
 name {patch}; fields (phi); operation sum; writeFields false;
 writeControl timeStep; writeInterval 1; writePrecision 15;}}
"""
    put(
        "system/controlDict",
        f"""
application simpleFoam;
startFrom startTime; startTime 0; stopAt endTime; endTime {iterations}; deltaT 1;
writeControl timeStep; writeInterval {iterations}; writeFormat ascii; writePrecision 15;
runTimeModifiable false;
functions {{{functions}}}""",
    )
    put(
        "system/fvSchemes",
        """
ddtSchemes {default steadyState;}
gradSchemes {default Gauss linear;}
divSchemes {
 default none;
 div(phi,U) bounded Gauss linearUpwind grad(U);
 div(phi,k) bounded Gauss upwind;
 div(phi,omega) bounded Gauss upwind;
 div((nuEff*dev2(T(grad(U))))) Gauss linear;
}
laplacianSchemes {default Gauss linear corrected;}
interpolationSchemes {default linear;}
snGradSchemes {default corrected;}
wallDist {method meshWave;}
""",
    )
    put(
        "system/fvSolution",
        """
solvers {
 p {solver GAMG; smoother GaussSeidel; tolerance 1e-8; relTol 0.05;}
 "(U|k|omega)" {solver smoothSolver; smoother symGaussSeidel; tolerance 1e-9; relTol 0.1;}
}
SIMPLE {nNonOrthogonalCorrectors 0;}
relaxationFactors {fields {p 0.3;} equations {U 0.7; k 0.7; omega 0.7;}}
""",
    )
    put(
        "constant/transportProperties",
        f"transportModel Newtonian; nu [0 2 -1 0 0 0 0] {c['nu']};",
    )
    put(
        "constant/turbulenceProperties",
        "simulationType laminar;"
        if model == "laminar"
        else "simulationType RAS; RAS {RASModel kOmegaSST; turbulence on; printCoeffs on;}",
    )
    k = 1.5 * (0.01 * c["speed"]) ** 2
    omega = k**0.5 / (0.09**0.25 * 0.07 * max(mesh.extents))
    fields = [
        ("U", "1 -1", vec([c["speed"], 0, 0]), "noSlip"),
        ("p", "2 -2", 0, "zeroGradient"),
    ]
    if model != "laminar":
        fields.extend(
            [
                ("k", "2 -2", k, "fixedValue"),
                ("omega", "0 -1", omega, "omegaWallFunction"),
                ("nut", "2 -1", 0, "nutLowReWallFunction"),
            ]
        )
    for name, dim, val, wall in fields:
        a, b = (
            ("zeroGradient", "fixedValue")
            if name == "p"
            else ("calculated", "calculated")
            if name == "nut"
            else ("fixedValue", "zeroGradient")
        )
        put(
            "0/" + name,
            f"""dimensions [0 {dim} 0 0 0 0];
internalField uniform {val};
boundaryField {{
 inlet {{type {a}; value uniform {val};}}
 outlet {{type {b}; value uniform {val};}}
 "side.*" {{type symmetryPlane;}}
 body {{type {wall}; value uniform {omega if name == "omega" else 0 if name != "U" else "(0 0 0)"};}}
}}""",
            "volVectorField" if name == "U" else "volScalarField",
        )
    return dict(
        background=cells.tolist(), nominal_surface_spacing_m=(spacing / 4).tolist()
    )
