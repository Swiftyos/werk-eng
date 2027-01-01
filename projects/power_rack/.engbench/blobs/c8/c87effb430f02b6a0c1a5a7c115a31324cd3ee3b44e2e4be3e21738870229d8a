SetFactory("OpenCASCADE");
Merge "input.step";
v() = Volume{:};
If (#v() > 1)
  BooleanUnion{ Volume{v(0)}; Delete; }{ Volume{v(1:#v()-1)}; Delete; }
EndIf
Mesh.CharacteristicLengthMin = 6.4;
Mesh.CharacteristicLengthMax = 25.6;
Mesh.ElementOrder = 1;
Mesh.MshFileVersion = 2.2;
Mesh.SaveAll = 0;
